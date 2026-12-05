import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmuxSessionNames } from "./pty-manager.js";

const execute = promisify(execFile);

/* Read live process ownership rather than terminal output, which survives a server exit. */
export async function terminalHasServer(sessionId: string): Promise<boolean> {
  for (const name of tmuxSessionNames(sessionId)) {
    try {
      const { stdout } = await execute("tmux", ["list-panes", "-t", `=${name}`, "-F", "#{pane_pid}"], { timeout: 2000 });
      const roots = stdout.trim().split(/\s+/).map(Number).filter(Number.isFinite);
      const processes = await execute("ps", ["-axo", "pid=,ppid="], { timeout: 2000 });
      const descendants = descendantPids(processes.stdout, roots);
      if (!descendants.size) continue;
      const listeners = await execute(process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof", ["-nP", "-a", "-p", [...descendants].join(","), "-iTCP", "-sTCP:LISTEN", "-Fp"], { timeout: 2000 });
      if (/^p\d+/m.test(listeners.stdout)) return true;
    } catch (error) {
      const failure = error as { code?: string | number; stdout?: string };
      if (failure.code === 1 && /^p\d+/m.test(failure.stdout ?? "")) return true;
      const code = failure.code;
      // Missing sessions and lsof's "no matches" exit are normal during polling.
      if (code !== 1 && code !== "ENOENT") console.error("Terminal server inspection failed:", error);
    }
  }
  return false;
}

export function descendantPids(processes: string, roots: number[]): Set<number> {
  const result = new Set(roots);
  const rows = processes.trim().split("\n").map((line) => line.trim().split(/\s+/).map(Number));
  let changed = true;
  while (changed) {
    changed = false;
    for (const [pid, parent] of rows) {
      if (pid > 0 && result.has(parent) && !result.has(pid)) {
        result.add(pid);
        changed = true;
      }
    }
  }
  return result;
}
