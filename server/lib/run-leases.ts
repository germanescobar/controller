import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { check, lock } from "proper-lockfile";
import { assertSafeId, sessionQueuesDir } from "./paths.js";

const RUN_LEASE_STALE_MS = 30_000;

// Leases this process currently holds. A lease whose lock file disappears
// while held is "compromised" and exits the process, so callers that tear
// down a Controller home (tests, migrations) must wait for this to drain.
const heldLeases = new Set<string>();

export async function acquireRunLease(lockfilePath: string): Promise<() => Promise<void>> {
  const release = await lock(lockfilePath, {
    lockfilePath,
    realpath: false,
    stale: RUN_LEASE_STALE_MS,
    update: 5_000,
    onCompromised: (error) => {
      console.error(`Run lease lost for ${lockfilePath}:`, error);
      process.exit(1);
    },
  });
  heldLeases.add(lockfilePath);
  return async () => {
    try {
      await release();
    } finally {
      heldLeases.delete(lockfilePath);
    }
  };
}

/** Lock files of the run leases this process holds right now. */
export function heldRunLeases(): string[] {
  return [...heldLeases];
}

export function hasLiveRunLease(lockfilePath: string) {
  return check(lockfilePath, { lockfilePath, realpath: false, stale: RUN_LEASE_STALE_MS });
}

async function leaseDirectory(worktreeId: string) {
  assertSafeId(worktreeId, "worktree");
  const directory = path.join(sessionQueuesDir(), "worktrees", worktreeId);
  await fs.mkdir(directory, { recursive: true });
  return fs.realpath(directory);
}

// Both sides publish before checking the other. A start must resolve the
// worktree *after* this check in case deletion already finished. Separate
// reader leases allow concurrent runs, including first turns with no id yet.
export async function claimWorktreeRun(worktreeId: string, sessionId?: string) {
  if (sessionId !== undefined) assertSafeId(sessionId, "session");
  const directory = await leaseDirectory(worktreeId);
  const release = await acquireRunLease(path.join(directory, `${sessionId ?? ""}.${randomUUID()}.run.lock`));
  try {
    if (!await hasLiveRunLease(path.join(directory, "delete.lock"))) return release;
  } catch (error) {
    await release();
    throw error;
  }
  await release();
  return null;
}

export async function claimWorktreeDeletion(worktreeId: string) {
  const directory = await leaseDirectory(worktreeId);
  try {
    return await acquireRunLease(path.join(directory, "delete.lock"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOCKED") return null;
    throw error;
  }
}

/** Only called while holding the deletion lease. Empty ids denote first turns. */
export async function liveWorktreeRuns(worktreeId: string): Promise<string[]> {
  const directory = await leaseDirectory(worktreeId);
  const ids: string[] = [];
  for (const name of await fs.readdir(directory)) {
    if (name.endsWith(".run.lock") && await hasLiveRunLease(path.join(directory, name))) {
      ids.push(name.split(".")[0]);
    }
  }
  return ids;
}
