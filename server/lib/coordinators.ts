import { generateCoordinatorHandoff } from "./coordinator-handoff.js";
import { getAgentSetting } from "./agent-settings.js";
import { getAgentProvider } from "./agents.js";
import { getProject, setProjectCoordinator } from "./projects.js";
import { ensureMainWorktree } from "./worktrees.js";
import { createUnstartedSession, readSessionHeader, removeUnstartedSession } from "./sessions.js";
import { withLock } from "./json-registry.js";
import { emitProjectEvent, emitSessionAdded } from "./events.js";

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

export class CoordinatorSwitchError extends Error {
  constructor(message: string, public readonly status = 409) { super(message); }
}

const preparing = new Set<string>();

/* Reserve switching without holding the registry lock during remote summarization. */
export async function replaceCoordinator(projectId: string, previousId: string, provider: string, model: string, prepareHandoff = generateCoordinatorHandoff): Promise<CoordinatorRef> {
  if (preparing.has(projectId)) throw new CoordinatorSwitchError("A coordinator switch is already preparing. Please retry shortly.");
  preparing.add(projectId);
  try {
    const project = await getProject(projectId);
    if (!project) throw new ProjectNotFoundError(projectId);
    if (project.coordinatorSessionId !== previousId) throw new CoordinatorSwitchError("Coordinator changed. Reopen the Coordinator before switching again.");
    const main = await ensureMainWorktree(project);
    const previous = await readSessionHeader(main.path, previousId);
    if (!previous || previous.status === "archived") throw new CoordinatorSwitchError("Current coordinator is unavailable");
    if (!getAgentProvider(provider) || !(await getAgentSetting(provider)).enabled) throw new CoordinatorSwitchError("Coordinator agent is unavailable or disabled", 400);
    // Match the session API's open model-id convention, including an empty provider default.
    if (model.length > 256 || /[\x00-\x1f]/.test(model)) throw new CoordinatorSwitchError("Invalid coordinator model", 400);
    if (previous.provider === provider && previous.model === model) return { projectId, worktreeId: main.id, sessionId: previousId, created: false };
    const summary = await prepareHandoff(main.path, previousId);
    const uri = `controller://project/${projectId}/worktree/${main.id}/session/${previousId}`;
    const handoff = `Handoff from previous coordinator: ${uri}\nBackground context only; the current user's request takes precedence.\n${summary}\nAny pending work remains on the previous session. Consult its monitors, wakes and child conversations there; do not duplicate that work.`;
    return await withLock(`coordinator:${projectId}`, async () => {
      if ((await getProject(projectId))?.coordinatorSessionId !== previousId) throw new CoordinatorSwitchError("Coordinator changed while preparing the handoff. Reopen the Coordinator.");
      const sessionId = await createUnstartedSession(main, COORDINATOR_TITLE, { provider, model, coordinatorHandoff: handoff });
      let updated;
      try {
        updated = await setProjectCoordinator(projectId, sessionId);
        if (!updated) throw new ProjectNotFoundError(projectId);
      } catch (error) {
        await removeUnstartedSession(main.path, sessionId);
        throw error;
      }
      // Publication succeeded: event delivery must not roll back durable state.
      try {
        emitProjectEvent({ type: "project_updated", project: updated });
        emitSessionAdded(projectId, main.id, sessionId);
      } catch (error) {
        console.error("[coordinator] Replacement published but event delivery failed:", error);
      }
      return { projectId, worktreeId: main.id, sessionId, created: true };
    });
  } finally {
    preparing.delete(projectId);
  }
}
