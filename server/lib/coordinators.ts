import { generateCoordinatorHandoff } from "./coordinator-handoff.js";
import { getAgentProvider } from "./agents.js";
import { getProject, setProjectCoordinator } from "./projects.js";
import { ensureMainWorktree } from "./worktrees.js";
import { createUnstartedSession, readSessionHeader, getSession, saveSession } from "./sessions.js";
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
    if (!await setProjectCoordinator(projectId, sessionId)) throw new ProjectNotFoundError(projectId);
    emitSessionAdded(projectId, main.id, sessionId);
    return { projectId, worktreeId: main.id, sessionId, created: true };
  });
}

/** Whether `sessionId` is the coordinator of `projectId`. */
export async function isCoordinatorSession(projectId: string, sessionId: string): Promise<boolean> {
  const project = await getProject(projectId);
  return project?.coordinatorSessionId === sessionId;
}

/* Serialize replacement with lazy creation; stale confirmations cannot replace a newer coordinator. */
export async function replaceCoordinator(projectId: string, previousId: string, provider: string, model: string, prepareHandoff = generateCoordinatorHandoff): Promise<CoordinatorRef> {
  return withLock(`coordinator:${projectId}`, async () => {
    const project = await getProject(projectId);
    if (!project) throw new ProjectNotFoundError(projectId);
    if (project.coordinatorSessionId !== previousId) throw new Error("Coordinator changed. Reopen the Coordinator before switching again.");
    const main = await ensureMainWorktree(project);
    const previous = await readSessionHeader(main.path, previousId);
    if (!previous || previous.status === "archived") throw new Error("Current coordinator is unavailable");
    if (!getAgentProvider(provider)) throw new Error("Unknown coordinator agent");
    if (previous.provider === provider && previous.model === model) return { projectId, worktreeId: main.id, sessionId: previousId, created: false };
    const handoff = await prepareHandoff(main.path, previousId);
    const sessionId = await createUnstartedSession(main, COORDINATOR_TITLE);
    const session = await getSession(main.path, sessionId);
    if (!session) throw new Error("Could not prepare replacement coordinator");
    await saveSession(main.path, { ...session, provider, model, coordinatorHandoff: handoff });
    if (!await setProjectCoordinator(projectId, sessionId)) throw new ProjectNotFoundError(projectId);
    emitSessionAdded(projectId, main.id, sessionId);
    return { projectId, worktreeId: main.id, sessionId, created: true };
  });
}
