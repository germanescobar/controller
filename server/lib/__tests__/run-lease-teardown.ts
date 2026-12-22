import { heldRunLeases } from "../run-leases.js";

/**
 * Wait for this process's run leases to be released before a test deletes
 * its Controller home (issue #566).
 *
 * A run releases its session and worktree leases asynchronously after the
 * stream a test awaited has ended. Deleting the home first leaves the
 * lease's heartbeat pointing at a missing lock, which proper-lockfile
 * reports as compromised and `acquireRunLease` answers with
 * `process.exit(1)` — failing every remaining test in the file.
 *
 * Returns false (and logs the held leases) when they outlive the timeout;
 * callers then keep the temp home so the original test failure surfaces
 * instead of a process exit.
 */
export async function waitForRunLeasesReleased(timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (heldRunLeases().length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const held = heldRunLeases();
  if (held.length === 0) return true;
  console.error(`[test teardown] run leases still held after ${timeoutMs}ms; keeping the temp home:`, held);
  return false;
}
