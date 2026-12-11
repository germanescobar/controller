import { coordinatorActivity, markCoordinatorSeen } from "../lib/coordinator-unread.js";
import { Router } from "express";
import {
  getProjects,
  getProject,
  findProjectByPath,
  addProject,
  updateProject,
  deleteProject,
} from "../lib/projects.js";
import { ensureMainWorktree, reconcileGitWorktrees } from "../lib/worktrees.js";
import { emitProjectEvent } from "../lib/events.js";

export const projectsRouter = Router();

projectsRouter.get("/", async (req, res) => {
  try {
    // `?cwd=<absolutePath>` returns the project whose `path` is an
    // ancestor of `cwd` (longest-prefix match), or `{ project: null }`
    // when no onboarded project owns it. The bare-array shape is
    // preserved when the query param is absent, so existing callers —
    // including the CLI's name-lookup in `resolveProjectId` — keep
    // working unchanged.
    //
    // `Cache-Control: no-store` keeps the sidebar from rendering a stale
    // project list when a new worktree is created or removed (the
    // auto-ETag `res.json()` sets would otherwise 304 the response
    // and the user would see the old list until a hard refresh).
    res.set("Cache-Control", "no-store");
    const cwd = typeof req.query.cwd === "string" ? req.query.cwd.trim() : "";
    if (cwd) {
      const project = await findProjectByPath(cwd);
      res.json({ project });
      return;
    }
    const projects = await getProjects();
    res.json(await Promise.all(projects.map(async (project) => ({ ...project, ...await coordinatorActivity(project) }))));
  } catch (err) {
    console.error("GET /projects error:", err);
    res.status(500).json({ error: (err as Error).message });
  }
});

projectsRouter.post("/:id/coordinator/seen", async (req, res, next) => {
  try {
    const project = await getProject(req.params.id);
    if (!project) return void res.status(404).json({ error: "Project not found" });
    const { sessionId, eventId } = req.body ?? {};
    if (typeof sessionId !== "string" || typeof eventId !== "string") {
      return void res.status(400).json({ error: "Session and message IDs are required" });
    }
    await markCoordinatorSeen(project, sessionId, eventId);
    res.sendStatus(204);
  } catch (error) {
    next(error);
  }
});

projectsRouter.post("/", async (req, res) => {
  try {
    const { name, path, setupCommands, runCommands } = req.body as {
      name: string;
      path: string;
      setupCommands?: string;
      runCommands?: string;
    };
    if (!name || !path) {
      res.status(400).json({ error: "name and path are required" });
      return;
    }
    const project = await addProject(name, path, setupCommands, runCommands);
    await ensureMainWorktree(project);
    try {
      await reconcileGitWorktrees(project);
    } catch (error) {
      console.error(`Failed to discover Git worktrees for ${project.path}:`, error);
    }
    // Sidebar in other windows refreshes the project list when it sees
    // this (issue #210).
    emitProjectEvent({ type: "project_added", project });
    res.status(201).json(project);
  } catch (err) {
    console.error("POST /projects error:", err);
    res.status(500).json({ error: (err as Error).message });
  }
});

projectsRouter.put("/:id", async (req, res) => {
  try {
    const { name, setupCommands, runCommands } = req.body as {
      name?: string;
      setupCommands?: string;
      runCommands?: string;
    };
    const updated = await updateProject(req.params.id, { name, setupCommands, runCommands });
    if (!updated) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    emitProjectEvent({ type: "project_updated", project: updated });
    res.json(updated);
  } catch (err) {
    console.error("PUT /projects/:id error:", err);
    res.status(500).json({ error: (err as Error).message });
  }
});

projectsRouter.delete("/:id", async (req, res) => {
  try {
    const deleted = await deleteProject(req.params.id);
    if (!deleted) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    emitProjectEvent({ type: "project_removed", projectId: req.params.id });
    res.json({ ok: true });
  } catch (err) {
    console.error("DELETE /projects error:", err);
    res.status(500).json({ error: (err as Error).message });
  }
});
