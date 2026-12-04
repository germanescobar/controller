import { getProject, setProjectCoordinator } from "./projects.js";
import { ensureMainWorktree } from "./worktrees.js";
import { createUnstartedSession, readSessionHeader } from "./sessions.js";
import { withLock } from "./json-registry.js";
import { emitSessionAdded } from "./events.js";

/*
 * Project coordinators (design §2.1): exactly one per project, always on
 * the main worktree, stored on the project record as
 * `coordinatorSessionId`. It is created lazily as a fresh, unstarted
 * session the first time a client asks for it — the same "empty composer"
 * shape a branched session uses, so no agent runs until the user writes.
 * Existing main-worktree sessions are never converted.
 */

export const COORDINATOR_TITLE = "Coordinator";

export interface CoordinatorRef {
  projectId: string;
  worktreeId: string;
  sessionId: string;
  created: boolean;
}

export class ProjectNotFoundError extends Error {
  constructor(projectId: string) {
    super(`Project not found: ${projectId}`);
    this.name = "ProjectNotFoundError";
  }
}

/**
 * Return the project's coordinator, creating it when the project has none
 * or its recorded session no longer exists (deleted or archived).
 */
export async function ensureCoordinator(projectId: string): Promise<CoordinatorRef> {
  return withLock(`coordinator:${projectId}`, async () => {
    const project = await getProject(projectId);
    if (!project) throw new ProjectNotFoundError(projectId);
    const main = await ensureMainWorktree(project);
    if (project.coordinatorSessionId) {
      const header = await readSessionHeader(main.path, project.coordinatorSessionId);
      if (header && header.status !== "archived") {
        return { projectId, worktreeId: main.id, sessionId: header.id, created: false };
      }
    }
    const sessionId = await createUnstartedSession(main, COORDINATOR_TITLE);
    await setProjectCoordinator(projectId, sessionId);
    emitSessionAdded(projectId, main.id, sessionId);
    return { projectId, worktreeId: main.id, sessionId, created: true };
  });
}

/** Whether `sessionId` is the coordinator of `projectId`. */
export async function isCoordinatorSession(projectId: string, sessionId: string): Promise<boolean> {
  const project = await getProject(projectId);
  return project?.coordinatorSessionId === sessionId;
}
