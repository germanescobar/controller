import { runGitCapture } from "./worktree-processes.js";
import type { Worktree } from "./worktrees.js";
import type { Task } from "../../shared/tasks.js";

/*
 * Marking a task Done offers to remove its worktree only when nothing would
 * be lost (design §3): no other active task uses the worktree, the checkout
 * is clean, and its branch is pushed or its PR is merged. Otherwise the
 * worktree is kept and the reason is shown.
 */

export type WorktreeRemovalOffer =
  | { eligible: true }
  | { eligible: false; reason: string };

export async function worktreeRemovalOffer(
  worktree: Worktree | undefined,
  listDirtyFiles: (cwd: string) => Promise<string[]>,
  activeTasksSharingWorktree: Pick<Task, "title">[] = []
): Promise<WorktreeRemovalOffer> {
  if (!worktree) return { eligible: false, reason: "the worktree is unknown" };
  if (activeTasksSharingWorktree.length > 0) {
    return { eligible: false, reason: `"${activeTasksSharingWorktree[0].title}" still uses it` };
  }
  if (worktree.isMain) return { eligible: false, reason: "it is the main worktree" };
  if (worktree.presence !== "active") return { eligible: false, reason: `the worktree is ${worktree.presence}` };
  const dirty = await listDirtyFiles(worktree.path);
  if (dirty.length > 0) {
    return { eligible: false, reason: `it has ${dirty.length} uncommitted change${dirty.length === 1 ? "" : "s"}` };
  }
  if (worktree.linkedPr?.state === "MERGED") return { eligible: true };
  const upstream = await runGitCapture(worktree.path, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  if (!upstream?.trim()) return { eligible: false, reason: "its branch has no upstream (not pushed)" };
  const ahead = await runGitCapture(worktree.path, ["rev-list", "--count", "@{u}..HEAD"]);
  const unpushed = Number(ahead?.trim() ?? "NaN");
  if (!Number.isFinite(unpushed)) return { eligible: false, reason: "could not compare the branch with its upstream" };
  if (unpushed > 0) {
    return { eligible: false, reason: `its branch has ${unpushed} unpushed commit${unpushed === 1 ? "" : "s"}` };
  }
  return { eligible: true };
}
