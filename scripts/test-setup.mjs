// Preloaded into every test process by `npm test` (`node --import`).
//
// Tests must behave the same whether they are launched from CI, a plain
// terminal, or a Controller agent session. An agent session's environment
// carries the real app home, the live server URL, ports and the agent's own
// session/task identity; inherited by a test, those leaked into fixtures (an
// outer launch token broke task-comment verification) and let any test that
// forgot to isolate itself touch the real Controller home (issue #566).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const AMBIENT_ENV = [
  "CONTROLLER_HOME",
  "CONTROLLER_SERVER_URL",
  "CONTROLLER_BASE_URL",
  "CONTROLLER_SESSION_ID",
  "CONTROLLER_TASK_ID",
  "CONTROLLER_TASK_COMMENT_LAUNCH_TOKEN",
  "CONTROLLER_DEV_INSTANCE",
  "CONTROLLER_DEV_LAUNCH_ID",
  "CONTROLLER_MEMORY_BACKEND",
  "CONTROLLER_ENCRYPT_SECRETS",
  "CONTROLLER_SHARED_STATE_LEGACY_OWNER_URL",
  "PORT",
  "PORT_OFFSET",
  "VITE_DEV_SERVER_PORT",
  "VITE_API_PORT",
  "SERVE_CLIENT_DIST",
  "CLIENT_DIST_DIR",
  "AGENT_INACTIVITY_TIMEOUT_MS",
  "SCHEDULER_TICK_INTERVAL_MS",
  "RUN_IDLE_PING_INTERVAL_MS",
  // Running inside tmux would point every tmux command at the caller's
  // server; the private socket below replaces it.
  "TMUX",
  "TMUX_PANE",
];

for (const key of AMBIENT_ENV) delete process.env[key];

// Fallback home for code paths a test does not isolate explicitly. Tests
// that need their own home still set CONTROLLER_HOME themselves. The name
// contains spaces so path quoting bugs surface in every run.
const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), "controller test env "));
const sandboxHome = path.join(sandboxRoot, "home");
fs.mkdirSync(sandboxHome);
process.env.CONTROLLER_HOME = sandboxHome;

// Fixtures commit to throwaway repos. Give git a known identity and ignore
// the machine's global/system config (signing, hooks, default branch), so
// results match between a developer machine and a fresh CI runner.
const gitConfig = path.join(sandboxRoot, "gitconfig");
fs.writeFileSync(gitConfig, "[user]\n\tname = Controller Tests\n\temail = tests@example.invalid\n");
process.env.GIT_CONFIG_GLOBAL = gitConfig;
process.env.GIT_CONFIG_NOSYSTEM = "1";

// Terminal tests drive real tmux sessions. Without this they shared the
// user's default tmux server (the one Controller's own terminals use) and
// its load. tmux places its socket under TMUX_TMPDIR; keep that path short
// because Unix socket paths are limited to ~104 bytes on macOS.
let tmuxDir;
if (process.platform !== "win32") {
  tmuxDir = fs.mkdtempSync(path.join("/tmp", "ctl-tmux-"));
  process.env.TMUX_TMPDIR = tmuxDir;
}

process.once("exit", () => {
  if (tmuxDir) {
    try {
      // Pin the private socket explicitly: a test may have replaced
      // process.env, and this must never reach the user's own server.
      const env = { ...process.env, TMUX_TMPDIR: tmuxDir };
      delete env.TMUX;
      execFileSync("tmux", ["kill-server"], { stdio: "ignore", timeout: 5_000, env });
    } catch {
      // No server was started, or tmux is not installed.
    }
  }
  for (const dir of [sandboxRoot, tmuxDir]) {
    if (!dir) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort: a lingering temp dir must not change the exit code.
    }
  }
});
