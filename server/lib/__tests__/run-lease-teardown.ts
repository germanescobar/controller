import fs from "node:fs/promises";
import path from "node:path";
import { heldRunLeases } from "../run-leases.js";

/**
 * Wait for this process's run leases under `home` to be released before a
 * test deletes that Controller home (issue #566).
 *
 * A run releases its session and worktree leases asynchronously after the
 * stream a test awaited has ended. Deleting the home first leaves the
 * lease's heartbeat pointing at a missing lock, which proper-lockfile
 * reports as compromised and `acquireRunLease` answers with
 * `process.exit(1)` — failing every remaining test in the file.
 *
 * Only leases inside `home` matter: one leaked by an earlier test must not
 * stall every later teardown in the same process.
 *
 * Returns false (and logs the held leases) when they outlive the timeout;
 * callers then keep the temp home so the original test failure surfaces
 * instead of a process exit.
 */
export async function waitForRunLeasesReleased(home: string, timeoutMs = 15_000): Promise<boolean> {
  const roots = new Set([path.resolve(home)]);
  try {
    roots.add(await fs.realpath(home));
  } catch {
    // Already gone: nothing under it can be compromised by deleting it.
  }
  const inHome = () => heldRunLeases().filter((lease) =>
    [...roots].some((root) => lease === root || lease.startsWith(root + path.sep)));
  const deadline = Date.now() + timeoutMs;
  while (inHome().length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const held = inHome();
  if (held.length === 0) return true;
  console.error(`[test teardown] run leases still held after ${timeoutMs}ms; keeping the temp home:`, held);
  return false;
}
