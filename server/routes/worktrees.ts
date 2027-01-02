import { withLock } from "../lib/json-registry.js";
import { mutateInDirectory } from "../lib/file-mutation.js";
import { terminalHasServer } from "../lib/terminal-servers.js";
import { Router, type Request, type Response } from "express";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { getProject, type Project } from "../lib/projects.js";
import {
  WORKTREE_NAME_REGEX,
  WORKTREE_NAME_MAX_LENGTH,
  addWorktree,
  getProjectWorktrees,
  getWorktree,
  isWorktreeUnavailable,
  isMainWorktreeName,
  removeWorktree,
  purgeWorktree,
  reconcileGitWorktrees,
  resolveWorktree,
  restoreWorktree,
  updateWorktree,
  worktreeNotFoundPayload,
  type Worktree,
} from "../lib/worktrees.js";
import { preserveUsage } from "../lib/usage-history.js";
import { projectStoreDir, projectWorktreesDir, worktreePath } from "../lib/paths.js";
import { getSessions, type SessionState } from "../lib/sessions.js";
import { claimWorktreeDeletion, liveWorktreeRuns } from "../lib/run-leases.js";
import { clearSessionRuntime, getSessionRuntime, hasLiveSessionRunLease } from "../lib/session-runtime.js";
import { listMonitors, stopMonitorsForSession } from "../lib/monitors.js";
import { refreshWorktreePullRequests } from "../lib/worktree-pull-requests.js";
import { ptyManager } from "../lib/pty-manager.js";
import {
  getTerminalTabs,
  removeTerminalTabsForWorktree,
  setTerminalTabs,
} from "../lib/terminal-tabs.js";
import {
  buildScriptEnv,
  buildTerminalScriptCommand,
  resolveProjectScripts,
  type ProjectScriptCommand,
} from "../lib/project-scripts.js";
import {
  SETUP_TIMEOUT_MS,
  runGitCapture,
  runGitExitCode,
  runScriptCommands,
  runStreamed,
} from "../lib/worktree-processes.js";
import {
  buildFileIndex,
  clampInt,
  MENTION_WALK_DEFAULT_DEPTH,
  MENTION_WALK_DEFAULT_LIMIT,
  MENTION_WALK_MAX_DEPTH,
  MENTION_WALK_MAX_LIMIT,
} from "../lib/file-index.js";
import { emitWorktreeAdded, emitWorktreeRemoved, emitWorktreeUpdated } from "../lib/events.js";

export const worktreesRouter = Router();

const RUN_TERMINAL_ID = "run";
const SOURCE_IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
};

// Track worktrees that currently have an in-flight setup run so we can refuse
// overlapping requests instead of racing two `setup.sh` invocations against
// each other.
const activeSetupRuns = new Set<string>();

function sseHeaders(res: Response) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
}

function sseSend(res: Response, obj: Record<string, unknown>) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function getQueryString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const first = value.find((item): item is string => typeof item === "string");
    return first;
  }
  return undefined;
}

worktreesRouter.get("/:projectId/branches", async (req, res) => {
  const project = await getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }
  try {
    const [branchList, head, defaultBranch] = await Promise.all([
      runGitCapture(project.path, ["branch", "--format=%(refname:short)"]),
      runGitCapture(project.path, ["symbolic-ref", "--short", "HEAD"]),
      resolveDefaultBranch(project.path),
    ]);
    const branches = sortBranchesWithDefault(
      (branchList ?? "").split("\n").map((b) => b.trim()).filter(Boolean),
      defaultBranch ?? head ?? null
    );
    res.json({ branches, head: head ?? null, defaultBranch: defaultBranch ?? null });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

async function resolveDefaultBranch(cwd: string): Promise<string | null> {
  // Prefer the remote's advertised default branch (origin/HEAD), which most
  // clones set automatically. Strip the "origin/" prefix if present.
  const remoteHead = await runGitCapture(cwd, [
    "symbolic-ref",
    "--short",
    "refs/remotes/origin/HEAD",
  ]);
  if (remoteHead) {
    const short = remoteHead.replace(/^origin\//, "");
    if (short) return short;
  }

  // Fall back to the locally-configured default branch name.
  const initDefault = await runGitCapture(cwd, ["config", "--get", "init.defaultBranch"]);
  if (initDefault) return initDefault;

  return null;
}

// Try to base the new worktree on `origin/<candidate>` so it starts from the
// up-to-date remote tip. Runs `git fetch origin <candidate>` first, streamed
// to the caller via `emit`. If the fetch fails, the remote ref is missing,
// or `origin` is not configured, fall back to the local ref — and ultimately
// to local HEAD — without aborting the request.
async function resolveBaseRef(
  project: { path: string },
  candidateBase: string | null,
  emit: (obj: Record<string, unknown>) => void
): Promise<string | null> {
  if (!candidateBase) {
    return await resolveLocalHead(project.path);
  }

  // Only fetch from `origin`. Repos with a different primary remote still
  // get local-HEAD behavior — the user can opt in by naming that remote
  // explicitly through a project-level setting (out of scope here).
  const remoteUrl = await runGitCapture(project.path, [
    "remote",
    "get-url",
    "origin",
  ]);
  if (!remoteUrl) {
    emit({
      type: "log",
      stream: "stdout",
      text: `no 'origin' remote configured — basing worktree on local ${candidateBase}\n`,
    });
    return await resolveLocalBranchOrHead(project.path, candidateBase);
  }

  const fetchArgs = ["fetch", "origin", candidateBase];
  emit({ type: "log", stream: "stdout", text: `git ${fetchArgs.join(" ")}\n` });
  const fetchExit = await runStreamed(
    "git",
    fetchArgs,
    project.path,
    (chunk, stream) => emit({ type: "log", stream, text: chunk })
  );
  if (fetchExit !== 0) {
    emit({
      type: "log",
      stream: "stderr",
      text: `git fetch origin ${candidateBase} failed (exit ${fetchExit}) — falling back to local ${candidateBase}\n`,
    });
    return await resolveLocalBranchOrHead(project.path, candidateBase);
  }

  // Prefer the freshly fetched remote tracking ref. Fall back to the local
  // ref if it doesn't exist on the remote (branch only exists locally).
  const remoteRef = await runGitExitCode(project.path, [
    "show-ref",
    "--verify",
    "--quiet",
    `refs/remotes/origin/${candidateBase}`,
  ]);
  if (remoteRef === 0) {
    return `origin/${candidateBase}`;
  }

  // In clones with a narrow refspec (e.g. `--single-branch` clones, or any
  // repo where the user has overridden `remote.<name>.fetch`), `git fetch
  // origin <ref>` writes only to `FETCH_HEAD` and does not update
  // `refs/remotes/origin/<ref>`. Read `FETCH_HEAD` directly so the new
  // worktree still bases on the freshly fetched tip instead of falling
  // back to a stale local ref.
  const fetchedHead = await runGitCapture(project.path, [
    "rev-parse",
    "--verify",
    "FETCH_HEAD^{commit}",
  ]);
  if (fetchedHead) {
    emit({
      type: "log",
      stream: "stdout",
      text: `no refs/remotes/origin/${candidateBase} after fetch — basing worktree on FETCH_HEAD (${fetchedHead})\n`,
    });
    return fetchedHead;
  }

  emit({
    type: "log",
    stream: "stdout",
    text: `origin/${candidateBase} not found after fetch — basing worktree on local ${candidateBase}\n`,
  });
  return await resolveLocalBranchOrHead(project.path, candidateBase);
}

async function resolveLocalBranchOrHead(cwd: string, branch: string): Promise<string | null> {
  const exists = await runGitExitCode(cwd, [
    "show-ref",
    "--verify",
    "--quiet",
    `refs/heads/${branch}`,
  ]);
  if (exists === 0) return branch;
  return await resolveLocalHead(cwd);
}

async function resolveLocalHead(cwd: string): Promise<string | null> {
  const symbolic = await runGitCapture(cwd, ["symbolic-ref", "--short", "HEAD"]);
  if (symbolic) return symbolic;
  const commit = await runGitCapture(cwd, ["rev-parse", "HEAD"]);
  return commit ?? null;
}

function sortBranchesWithDefault(branches: string[], defaultBranch: string | null): string[] {
  if (!defaultBranch || !branches.includes(defaultBranch)) {
    return [...branches].sort((a, b) => a.localeCompare(b));
  }
  return [defaultBranch, ...branches.filter((b) => b !== defaultBranch).sort((a, b) => a.localeCompare(b))];
}

worktreesRouter.get("/:projectId/worktrees", async (req, res) => {
  const project = await getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }
  // `Cache-Control: no-store` keeps the sidebar from rendering a stale
  // worktree list when a new worktree is created or removed (matches
  // the same fix on the per-worktree sessions endpoint at
  // `server/routes/sessions.ts`).
  res.set("Cache-Control", "no-store");
  // `?includeRemoved=1` is the escape hatch used by the dedicated
  // archive view. The default response stays narrow: removed rows are
  // never shown in the normal sidebar, so a "removed" entry showing
  // up there is always a bug, not a feature. The dedicated view
  // passes the flag explicitly.
  const includeRemoved = getQueryString(req.query.includeRemoved) === "1";
  try {
    const added = await reconcileGitWorktrees(project);
    for (const worktree of added) emitWorktreeAdded(project.id, worktree);
  } catch (error) {
    console.error(`Failed to refresh Git worktrees for ${project.path}:`, error);
  }
  const worktrees = await getProjectWorktrees(project.id, { includeRemoved });
  refreshWorktreePullRequests(project.path, worktrees, (updated) =>
    emitWorktreeUpdated(project.id, updated)
  );
  const hasRunScript = (await resolveProjectScripts(project.path)).run.length > 0;
  res.json(await Promise.all(worktrees.map(async (worktree) => {
    // The toggle controls Run terminals only; general listeners use server-status.
    const serverRunning = hasRunScript && worktree.presence === "active" &&
      (await runningServerTerminalIds(project.id, worktree.id)).length > 0;
    return {
      ...worktree,
      hasRunScript,
      serverRunning,
    };
  })));
});

worktreesRouter.get("/:projectId/server-status", async (req, res) => {
  const worktreeId = getQueryString(req.query.worktreeId);
  if (!worktreeId) { res.status(400).json({ error: "worktreeId is required" }); return; }
  const worktree = await getWorktree(req.params.projectId, worktreeId);
  if (!worktree) { res.status(404).json({ error: "Worktree not found" }); return; }
  const prefix = `${req.params.projectId}:${worktreeId}:`;
  const terminals = ptyManager.listLiveByPrefix(prefix);
  const states = await Promise.all(terminals.map((terminal) => terminalHasServer(`${prefix}${terminal.id}`)));
  res.json({ running: states.some(Boolean) });
});

worktreesRouter.get("/:projectId/terminal-tabs", async (req, res) => {
  const project = await getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  const worktree = await resolveWorktree(project.id, getQueryString(req.query.worktreeId));
  if (!worktree) {
    res.status(404).json(
      await worktreeNotFoundPayload(
        project.id,
        getQueryString(req.query.worktreeId)
      )
    );
    return;
  }

  const tabs = await getTerminalTabs(project.id, worktree.id);
  res.json({ tabs });
});

worktreesRouter.get("/:projectId/source", async (req, res) => {
  const project = await getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  const worktree = await resolveWorktree(project.id, getQueryString(req.query.worktreeId));
  if (!worktree) {
    res.status(404).json(
      await worktreeNotFoundPayload(
        project.id,
        getQueryString(req.query.worktreeId)
      )
    );
    return;
  }

  const requestedPath = getQueryString(req.query.path);
  if (!requestedPath) {
    res.status(400).json({ error: "path is required" });
    return;
  }

  const absolutePath = path.isAbsolute(requestedPath)
    ? requestedPath
    : path.resolve(worktree.path, requestedPath);

  try {
    const worktrees = await getProjectWorktrees(project.id);
    const allowedRoots = [
      project.path,
      worktree.path,
      ...worktrees.filter((item) => !isWorktreeUnavailable(item)).map((item) => item.path),
    ];
    const [targetRealPath, ...rootRealPaths] = await Promise.all([
      fs.realpath(absolutePath),
      ...Array.from(new Set(allowedRoots)).map((root) => fs.realpath(root)),
    ]);
    const matchingRoot = rootRealPaths
      .map((rootRealPath) => ({
        rootRealPath,
        relativePath: path.relative(rootRealPath, targetRealPath),
      }))
      .filter(
        ({ relativePath }) =>
          relativePath === "" ||
          (!relativePath.startsWith("..") && !path.isAbsolute(relativePath))
      )
      .sort((a, b) => b.rootRealPath.length - a.rootRealPath.length)[0];

    if (!matchingRoot) {
      res.status(403).json({ error: "File is outside this project" });
      return;
    }

    const stat = await fs.stat(targetRealPath);
    if (!stat.isFile()) {
      res.status(400).json({ error: "Path does not reference a file" });
      return;
    }

    // Markdown previews request project images through this same path gate.
    // Only raster formats are served; SVG can contain active content.
    const imageType = SOURCE_IMAGE_TYPES[path.extname(targetRealPath).toLowerCase()];
    if (getQueryString(req.query.format) === "image") {
      if (!imageType) {
        res.status(415).json({ error: "Unsupported image format" });
        return;
      }
      if (stat.size > 10 * 1024 * 1024) {
        res.status(413).json({ error: "Image is too large to preview" });
        return;
      }
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.type(imageType).send(await fs.readFile(targetRealPath));
      return;
    }

    if (imageType) {
      if (stat.size > 10 * 1024 * 1024) {
        res.status(413).json({ error: "Image is too large to preview" });
        return;
      }
      res.json({
        path: targetRealPath,
        relativePath: matchingRoot.relativePath || path.basename(targetRealPath),
        content: "",
        image: true,
      });
      return;
    }

    const maxSourceFileBytes = 1024 * 1024;
    if (stat.size > maxSourceFileBytes) {
      res.status(413).json({ error: "File is too large to preview" });
      return;
    }

    const content = await fs.readFile(targetRealPath, "utf-8");
    res.json({
      path: targetRealPath,
      relativePath: matchingRoot.relativePath || path.basename(targetRealPath),
      content,
      // File mtime at the moment the read happened. The client
      // echoes this back as `?baseMtime=…` on PUT so a concurrent
      // external write (an agent rewriting the file, a teammate
      // pushing to a shared checkout) is detected as a 412 instead
      // of being silently clobbered (Codex P1 review, PR #422).
      mtime: stat.mtime.toISOString(),
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      res.status(404).json({ error: "File not found" });
      return;
    }
    console.error("GET /projects/:projectId/source error:", err);
    res.status(500).json({ error: (err as Error).message });
  }
});

/*
 * Save the contents of a file inside the active worktree. Mirrors the
 * path-safety rules of the GET `/source` handler above: the requested
 * path must resolve (via `fs.realpath` for the parent directory) to a
 * regular file inside the project root, the worktree path, or one of
 * the project's other worktree roots. This stops a malicious or
 * confused client from writing outside the workspace — same trust
 * model as the read endpoint, intentionally symmetric.
 *
 * Capped at the same 1 MiB ceiling as the read endpoint. Pairs with
 * the in-experience editor in `SourceViewerPanel` (see
 * `client/src/components/SourceEditor.tsx`) so the Files tab can save
 * changes back to disk. Returns the new file metadata so the client
 * can re-sync its `SourceFilePreview` cache without a follow-up read.
 */
worktreesRouter.put("/:projectId/source", async (req, res) => {
  const project = await getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  const worktree = await resolveWorktree(project.id, getQueryString(req.query.worktreeId));
  if (!worktree) {
    res.status(404).json(
      await worktreeNotFoundPayload(
        project.id,
        getQueryString(req.query.worktreeId)
      )
    );
    return;
  }

  const requestedPath = getQueryString(req.query.path);
  if (!requestedPath) {
    res.status(400).json({ error: "path is required" });
    return;
  }

  const body = (req.body ?? {}) as { content?: unknown; baseMtime?: unknown };
  if (typeof body.content !== "string") {
    res.status(400).json({ error: "content must be a string" });
    return;
  }
  // Optional revision token: the ISO mtime the client captured when
  // it last read the file. When present and the file already exists
  // on disk, we compare against the current mtime and reject the
  // write with 412 if they disagree — protecting against the case
  // where the user typed for a while, the file was changed by an
  // agent or another process in the meantime, and a blind PUT
  // would clobber the external edit (Codex P1 review, PR #422).
  // Absent baseMtime (older clients, or a brand-new file) means
  // "skip the check" — we still apply the path-safety gate above.
  const baseMtimeRaw = body.baseMtime;
  const baseMtimeParsed =
    typeof baseMtimeRaw === "string" && baseMtimeRaw.trim()
      ? new Date(baseMtimeRaw)
      : null;
  const baseMtime =
    baseMtimeParsed && !Number.isNaN(baseMtimeParsed.getTime())
      ? baseMtimeParsed
      : null;

  const absolutePath = path.isAbsolute(requestedPath)
    ? requestedPath
    : path.resolve(worktree.path, requestedPath);

  try {
    const worktrees = await getProjectWorktrees(project.id);
    const allowedRoots = [
      project.path,
      worktree.path,
      ...worktrees.filter((item) => !isWorktreeUnavailable(item)).map((item) => item.path),
    ];

    // For an existing file we can `realpath` it directly; for a new
    // file we have to walk the parent directory instead and append
    // the basename — the file itself doesn't exist yet so `realpath`
    // would ENOENT. Both branches still resolve every symlink on the
    // way so a symlinked file under the project root is accepted
    // only when the symlink target is *also* under an allowed root.
    let targetRealPath: string;
    try {
      targetRealPath = await fs.realpath(absolutePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      const parentDir = path.dirname(absolutePath);
      const parentReal = await fs.realpath(parentDir);
      targetRealPath = path.join(parentReal, path.basename(absolutePath));
    }

    const rootRealPaths = await Promise.all(
      Array.from(new Set(allowedRoots)).map((root) => fs.realpath(root))
    );
    const matchingRoot = rootRealPaths
      .map((rootRealPath) => ({
        rootRealPath,
        relativePath: path.relative(rootRealPath, targetRealPath),
      }))
      .filter(
        ({ relativePath }) =>
          relativePath === "" ||
          (!relativePath.startsWith("..") && !path.isAbsolute(relativePath))
      )
      .sort((a, b) => b.rootRealPath.length - a.rootRealPath.length)[0];

    if (!matchingRoot) {
      res.status(403).json({ error: "File is outside this project" });
      return;
    }

    const maxSourceFileBytes = 1024 * 1024;
    const byteLength = Buffer.byteLength(body.content, "utf-8");
    if (byteLength > maxSourceFileBytes) {
      res.status(413).json({ error: "File is too large to save" });
      return;
    }

    // Reject directories outright — we only write file contents. The
    // file explorer never lists a directory as a preview target, but
    // a stale path could still be in flight from the client; failing
    // here is friendlier than letting `fs.writeFile` error on EISDIR.
    let existingStat: Awaited<ReturnType<typeof fs.stat>> | null = null;
    try {
      existingStat = await fs.stat(targetRealPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    if (existingStat && !existingStat.isFile()) {
      res.status(400).json({ error: "Path does not reference a file" });
      return;
    }

    // Optimistic concurrency: if the client supplied a `baseMtime`
    // and the file already exists on disk, the on-disk mtime must
    // still match — otherwise an external write happened between
    // the GET and the PUT and a blind write would clobber it. We
    // don't apply the check for brand-new files (`existingStat`
    // null) because there's no previous revision to disagree with,
    // and we don't apply it when the client opted out by omitting
    // `baseMtime` (back-compat for older callers).
    if (baseMtime && existingStat) {
      if (existingStat.mtime.getTime() !== baseMtime.getTime()) {
        res.status(412).json({
          error: "File changed on disk since it was opened",
          currentMtime: existingStat.mtime.toISOString(),
        });
        return;
      }
    }

    await fs.writeFile(targetRealPath, body.content, "utf-8");
    const savedStat = await fs.stat(targetRealPath);
    res.json({
      path: targetRealPath,
      relativePath: matchingRoot.relativePath || path.basename(targetRealPath),
      content: body.content,
      savedAt: savedStat.mtime.toISOString(),
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      res.status(404).json({ error: "File not found" });
      return;
    }
    console.error("PUT /projects/:projectId/source error:", err);
    res.status(500).json({ error: (err as Error).message });
  }
});

async function mutateFile(req: Request<{ projectId: string }>, res: Response) {
  const { name, newName, directory = "", type = "file" } = req.body ?? {};
  if (type !== "directory" && type !== "file") {
    res.status(400).json({ error: "Expected a file or folder." });
    return;
  }
  const rename = req.method === "PATCH";
  if (typeof directory !== "string" || directory.includes("\0") ||
      path.isAbsolute(directory) || directory.split(/[/\\]/).some(part => part === ".." || part.toLowerCase() === ".git")) {
    res.status(400).json({ error: "Choose a folder in this worktree." });
    return;
  }
  const project = await getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }
  const { worktreeId } = req.query;
  if (worktreeId !== undefined && (typeof worktreeId !== "string" || !worktreeId)) {
    res.status(400).json({ error: "Invalid worktree" });
    return;
  }
  const worktree = await resolveWorktree(project.id, worktreeId);
  if (!worktree) {
    res.status(404).json(await worktreeNotFoundPayload(project.id, worktreeId));
    return;
  }

  try {
    const root = await fs.realpath(worktree.path);
    // Serialize explorer changes, including recursive folder removals.
    await withLock(root, async () => {
      const parent = path.join(root, directory);
      // Compare canonical paths on both sides (e.g. /var and /private/var).
      // A nested checkout belongs to its own explorer, including its contents.
      const worktrees = await getProjectWorktrees(project.id);
      for (const other of worktrees) {
        if (other.id === worktree.id || isWorktreeUnavailable(other)) continue;
        const nested = await fs.realpath(other.path);
        if (!nested.startsWith(root + path.sep)) continue;
        const folder = type === "directory" && req.method !== "POST" && typeof name === "string"
          ? path.join(parent, name) : null;
        if (parent === nested || parent.startsWith(nested + path.sep) ||
            (folder && (folder === nested || nested.startsWith(folder + path.sep)))) {
          res.status(403).json({ error: "This operation would change another worktree." });
          return;
        }
      }
      await mutateInDirectory(parent, req.method, name, newName, type);
      if (req.method === "DELETE") {
        res.sendStatus(204);
        return;
      }
      const target = path.join(parent, rename ? newName : name);
      res.status(rename ? 200 : 201).json({
        name: path.basename(target), path: target, relativePath: path.relative(root, target), type,
      });
    });
  } catch (err) {
    switch ((err as NodeJS.ErrnoException).code) {
      case "EINVAL":
        res.status(400).json({ error: (err as Error).message });
        return;
      case "NOT_FOLDER":
        res.status(400).json({ error: "Expected a folder, not a file or symbolic link." });
        return;
      case "PARTIAL_DELETE":
        res.status(409).json({
          code: "PARTIAL_DELETE",
          error: "Could not delete the entire folder. Some contents may have been removed.",
        });
        return;
      case "NOT_FILE":
        res.status(400).json({ error: "Only regular files can be renamed or deleted." });
        return;
      case "RENAME_UNAVAILABLE":
        res.status(503).json({ error: "Safe rename is unavailable because Controller could not load Koffi. Reinstall Controller and try again." });
        return;
      case "ENOTSUP":
      case "EOPNOTSUPP":
      case "ENOSYS":
        res.status(409).json({ error: "This filesystem does not support safe renaming." });
        return;
      case "ENOTEMPTY":
      case "EEXIST":
        res.status(409).json({ error: "A file or folder with this name already exists." });
        return;
      case "ENOENT":
      case "ENOTDIR":
        res.status(404).json({ error: "File or folder not found." });
        return;
      case "ENAMETOOLONG":
        res.status(400).json({ error: "File name is too long." });
        return;
      case "ELOOP":
      case "EPERM":
      case "EACCES":
        res.status(403).json({ error: "Cannot modify files in this folder." });
        return;
      default:
        console.error(req.method, "/projects/:projectId/files error:", err);
        res.status(500).json({ error: "File operation failed." });
    }
  }
}

worktreesRouter.post("/:projectId/files", mutateFile);
worktreesRouter.patch("/:projectId/files", mutateFile);
worktreesRouter.delete("/:projectId/files", mutateFile);

worktreesRouter.get("/:projectId/files", async (req, res) => {
  const project = await getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  const worktree = await resolveWorktree(project.id, getQueryString(req.query.worktreeId));
  if (!worktree) {
    res.status(404).json(
      await worktreeNotFoundPayload(
        project.id,
        getQueryString(req.query.worktreeId)
      )
    );
    return;
  }

  const requestedPath = getQueryString(req.query.path);
  const absolutePath = requestedPath
    ? path.isAbsolute(requestedPath)
      ? requestedPath
      : path.resolve(worktree.path, requestedPath)
    : worktree.path;

  try {
    const [rootRealPath, targetRealPath] = await Promise.all([
      fs.realpath(worktree.path),
      fs.realpath(absolutePath),
    ]);
    const relativePath = path.relative(rootRealPath, targetRealPath);
    const isInsideWorktree =
      relativePath === "" ||
      (!relativePath.startsWith("..") && !path.isAbsolute(relativePath));

    if (!isInsideWorktree) {
      res.status(403).json({ error: "Directory is outside the selected worktree" });
      return;
    }

    const stat = await fs.stat(targetRealPath);
    if (!stat.isDirectory()) {
      res.status(400).json({ error: "Path does not reference a directory" });
      return;
    }

    const dirents = await fs.readdir(targetRealPath, { withFileTypes: true });
    const entries = dirents
      .filter((entry) => entry.isDirectory() || entry.isFile())
      .map((entry) => {
        const entryPath = path.join(targetRealPath, entry.name);
        const entryRelativePath = path.relative(rootRealPath, entryPath);
        return {
          name: entry.name,
          path: entryPath,
          relativePath: entryRelativePath,
          type: entry.isDirectory() ? "directory" : "file",
        };
      })
      .sort((a, b) => {
        if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

    res.json({
      path: targetRealPath,
      relativePath: relativePath || ".",
      entries,
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      res.status(404).json({ error: "Directory not found" });
      return;
    }
    console.error("GET /projects/:projectId/files error:", err);
    res.status(500).json({ error: (err as Error).message });
  }
});

/*
 * Recursive file/directory walk for the `@`-mention picker (issue #312).
 * The actual walk lives in `server/lib/file-index.ts` so its bounds
 * and denylist are unit-testable in isolation; this route is a thin
 * adapter that resolves the worktree root and clamps the query
 * parameters.
 */
worktreesRouter.get("/:projectId/file-index", async (req, res) => {
  const project = await getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }
  const worktree = await resolveWorktree(
    project.id,
    getQueryString(req.query.worktreeId),
  );
  if (!worktree) {
    res.status(404).json(
      await worktreeNotFoundPayload(
        project.id,
        getQueryString(req.query.worktreeId)
      )
    );
    return;
  }
  const depth = clampInt(
    getQueryString(req.query.depth),
    MENTION_WALK_DEFAULT_DEPTH,
    1,
    MENTION_WALK_MAX_DEPTH,
  );
  const limit = clampInt(
    getQueryString(req.query.limit),
    MENTION_WALK_DEFAULT_LIMIT,
    1,
    MENTION_WALK_MAX_LIMIT,
  );

  let rootRealPath: string;
  try {
    rootRealPath = await fs.realpath(worktree.path);
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
    return;
  }
  const result = await buildFileIndex(rootRealPath, depth, limit);
  res.json(result);
});

worktreesRouter.put("/:projectId/terminal-tabs", async (req, res) => {
  const project = await getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  const worktree = await resolveWorktree(project.id, getQueryString(req.query.worktreeId));
  if (!worktree) {
    res.status(404).json(
      await worktreeNotFoundPayload(
        project.id,
        getQueryString(req.query.worktreeId)
      )
    );
    return;
  }

  const body = req.body as { tabs?: unknown; removeTerminalId?: unknown };
  const removeTerminalId =
    typeof body.removeTerminalId === "string" ? body.removeTerminalId : undefined;
  // Issue #296: the user closing a tab is authoritative. The WebSocket-based
  // close path can lose the kill (the WS may still be CONNECTING, or the
  // unmount calls plain `ws.close()` which the server treats as a disconnect),
  // and the next 2s `getTerminalTabs` poll would re-merge the still-alive tmux
  // session as a fresh tab. Kill the underlying PTY here, before
  // `setTerminalTabs` reads `listTmuxTerminalIds`, so the tab cannot come back.
  if (removeTerminalId) {
    ptyManager.kill(`${project.id}:${worktree.id}:${removeTerminalId}`);
  }
  const tabs = await setTerminalTabs(project.id, worktree.id, body.tabs, {
    removeTerminalId,
  });
  res.json({ tabs });
});

worktreesRouter.post("/:projectId/run-script", async (req, res) => {
  const project = await getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  const worktree = await resolveWorktree(project.id, getQueryString(req.query.worktreeId));
  if (!worktree) {
    res.status(404).json(
      await worktreeNotFoundPayload(
        project.id,
        getQueryString(req.query.worktreeId)
      )
    );
    return;
  }
  if (isWorktreeUnavailable(worktree)) {
    res.status(409).json({ error: `Cannot run scripts in a ${worktree.presence} worktree` });
    return;
  }

  try {
    const scripts = await resolveProjectScripts(project.path);
    if (scripts.run.length === 0) {
      res.status(404).json({ error: "No run script configured" });
      return;
    }

    const terminalId = scripts.runMode === "nonconcurrent"
      ? RUN_TERMINAL_ID
      : `run-${Date.now().toString(36)}`;

    const terminalKey = `${project.id}:${worktree.id}:${terminalId}`;
    if (scripts.runMode === "nonconcurrent") {
      ptyManager.kill(terminalKey);
    }

    const tabs = await setTerminalTabs(project.id, worktree.id, [
      ...(await getTerminalTabs(project.id, worktree.id)),
      { id: terminalId, label: "Run" },
    ]);

    const env = buildScriptEnv({ project, worktree });
    const command = buildTerminalScriptCommand(scripts.run);
    ptyManager.runCommand(terminalKey, worktree.path, command, env);
    announceRunStateChange(project.id, worktree, true);

    res.json({ ok: true, terminalId, tabs });
  } catch (err) {
    console.error("POST /projects/:projectId/run-script error:", err);
    res.status(500).json({ error: (err as Error).message });
  }
});

// Stop the worktree's run server by interrupting its run terminals. The tabs
// and their output stay so the user can still read the server's logs.
worktreesRouter.post("/:projectId/stop-run-script", async (req, res) => {
  const project = await getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }
  const worktree = await resolveWorktree(project.id, getQueryString(req.query.worktreeId));
  if (!worktree) {
    res.status(404).json(
      await worktreeNotFoundPayload(project.id, getQueryString(req.query.worktreeId))
    );
    return;
  }
  try {
    const stoppedTerminalIds = await runningServerTerminalIds(project.id, worktree.id);
    for (const terminalId of stoppedTerminalIds) {
      ptyManager.interrupt(`${project.id}:${worktree.id}:${terminalId}`);
    }
    if (stoppedTerminalIds.length > 0) announceRunStateChange(project.id, worktree, false);
    res.json({ ok: true, stoppedTerminalIds });
  } catch (err) {
    console.error("POST /projects/:projectId/stop-run-script error:", err);
    res.status(500).json({ error: (err as Error).message });
  }
});

worktreesRouter.get(
  "/:projectId/worktrees/:worktreeId/setup-log",
  async (req, res) => {
    const project = await getProject(req.params.projectId);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    const worktree = await getWorktree(project.id, req.params.worktreeId);
    if (!worktree) {
      res.status(404).json(
        await worktreeNotFoundPayload(project.id, req.params.worktreeId)
      );
      return;
    }
    if (!worktree.setupLogPath) {
      res.json({ log: null });
      return;
    }
    try {
      const log = await fs.readFile(worktree.setupLogPath, "utf-8");
      res.json({
        log,
        exitCode: worktree.setupExitCode ?? null,
        ranAt: worktree.setupRanAt ?? null,
      });
    } catch {
      res.json({ log: null });
    }
  }
);

worktreesRouter.post(
  "/:projectId/worktrees/:worktreeId/run-setup",
  async (req, res) => {
    const project = await getProject(req.params.projectId);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    const worktree = await getWorktree(project.id, req.params.worktreeId);
    if (!worktree) {
      res.status(404).json(
        await worktreeNotFoundPayload(project.id, req.params.worktreeId)
      );
      return;
    }
    if (isWorktreeUnavailable(worktree)) {
      res.status(409).json({ error: `Cannot run setup in a ${worktree.presence} worktree` });
      return;
    }

    // Reserve the run slot before any await so two concurrent requests
    // can't both pass a presence check and then race on the same worktree
    // (and `.coding-agent/setup.log`). The key is released in the `finally`
    // below regardless of which path exits.
    const runKey = `${project.id}:${worktree.id}`;
    if (activeSetupRuns.has(runKey)) {
      res.status(409).json({ error: "setup is already running for this worktree" });
      return;
    }
    activeSetupRuns.add(runKey);

    let clientConnected = true;
    req.on("close", () => {
      clientConnected = false;
    });

    let responseEnded = false;
    function emit(obj: Record<string, unknown>) {
      if (clientConnected) sseSend(res, obj);
    }

    try {
      let scripts;
      try {
        scripts = await resolveProjectScripts(project.path);
      } catch (err) {
        res.status(500).json({ error: (err as Error).message });
        responseEnded = true;
        return;
      }
      if (scripts.setup.length === 0) {
        res.status(404).json({ error: "No setup script configured" });
        responseEnded = true;
        return;
      }

      sseHeaders(res);

      emit({ type: "started", worktreeId: worktree.id });

      const codingAgentDir = path.join(worktree.path, ".coding-agent");
      await fs.mkdir(codingAgentDir, { recursive: true });
      const setupLogPath = path.join(codingAgentDir, "setup.log");

      emit({
        type: "log",
        stream: "stdout",
        text: `Running ${formatScriptLabels(scripts.setup)}\n`,
      });

      let exitCode = 0;
      let timedOut = false;
      try {
        const result = await runScriptCommands(
          scripts.setup,
          worktree.path,
          buildScriptEnv({ project, worktree }),
          setupLogPath,
          (chunk, stream) => emit({ type: "log", stream, text: chunk })
        );
        exitCode = result.exitCode;
        timedOut = result.timedOut;
      } catch (err) {
        emit({
          type: "error",
          text: `setup run failed: ${(err as Error).message}`,
        });
      }

      let finalWorktree;
      try {
        await updateWorktree(worktree.id, {
          setupRanAt: new Date().toISOString(),
          setupExitCode: timedOut ? -1 : exitCode,
          setupLogPath,
        });
        finalWorktree = await getWorktree(project.id, worktree.id);
      } catch (err) {
        emit({
          type: "error",
          text: `failed to persist setup result: ${(err as Error).message}`,
        });
      }

      if (timedOut) {
        emit({
          type: "error",
          text: `setup timed out after ${SETUP_TIMEOUT_MS / 1000}s`,
        });
      } else if (exitCode !== 0) {
        emit({
          type: "error",
          text: `setup exited with ${exitCode}`,
        });
      }

      emit({
        type: "done",
        exitCode: timedOut ? -1 : exitCode,
        worktree: finalWorktree,
      });
      // Notify other windows that the worktree's setup state changed so
      // their sidebar can drop the "running setup" indicator without
      // polling. `finalWorktree` is the source of truth — fall back to
      // the pre-call worktree so the event still has the new fields if
      // persistence failed mid-flight.
      emitWorktreeUpdated(project.id, finalWorktree ?? worktree);
    } finally {
      activeSetupRuns.delete(runKey);
      if (!responseEnded && clientConnected) {
        res.end();
      }
    }
  }
);

worktreesRouter.post("/:projectId/worktrees", async (req, res) => {
  const project = await getProject(req.params.projectId);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  const body = req.body as {
    name?: string;
    branch?: string;
    baseBranch?: string;
  };
  const plan = await planWorktreeCreate(project, body ?? {});
  if ("error" in plan) {
    res.status(plan.status).json({ error: plan.error });
    return;
  }

  sseHeaders(res);
  let clientConnected = true;
  req.on("close", () => {
    clientConnected = false;
  });

  function emit(obj: Record<string, unknown>) {
    if (clientConnected) sseSend(res, obj);
  }

  const result = await runWorktreeCreate(project, plan, emit);
  if ("worktree" in result) emit({ type: "done", exitCode: 0, worktree: result.worktree });
  else emit({ type: "done", exitCode: result.exitCode });
  if (clientConnected) res.end();
});

/** A validated worktree creation request. */
export interface WorktreeCreatePlan {
  name: string;
  branch: string;
  baseBranch?: string;
  targetPath: string;
}

/**
 * Validate a worktree creation request (name rules, reserved and reused
 * names, free target path) without touching git. Returns the HTTP status
 * and message for a rejected request.
 */
export async function planWorktreeCreate(
  project: Project,
  input: { name?: string; branch?: string; baseBranch?: string }
): Promise<WorktreeCreatePlan | { status: number; error: string }> {
  const name = input.name;
  if (!name || typeof name !== "string") return { status: 400, error: "name is required" };
  if (name.length > WORKTREE_NAME_MAX_LENGTH) return { status: 400, error: "name too long" };
  if (!WORKTREE_NAME_REGEX.test(name)) {
    return { status: 400, error: "name must match ^[a-z0-9][a-z0-9._-]*$" };
  }
  if (isMainWorktreeName(name)) return { status: 400, error: "name 'main' is reserved" };

  // Include the archived rows here: session storage is keyed by
  // worktree path, so reusing a removed worktree's name would
  // merge its historical sessions into the new one. The sidebar's
  // default response already hides these, but the create path
  // needs the full list to detect the name collision.
  const existingWorktrees = await getProjectWorktrees(project.id, {
    includeRemoved: true,
  });
  const sameName = existingWorktrees.find((w) => w.name === name);
  if (sameName) {
    return {
      status: 409,
      error: sameName.presence === "removed"
        ? "a removed worktree with this name keeps its conversation history; choose another name"
        : "worktree with this name already exists",
    };
  }

  const targetPath = worktreePath(project.id, name);
  if (existsSync(targetPath)) return { status: 409, error: `path already exists: ${targetPath}` };
  return {
    name,
    branch: input.branch?.trim() || name,
    ...(input.baseBranch?.trim() ? { baseBranch: input.baseBranch.trim() } : {}),
    targetPath,
  };
}

/**
 * Create the git worktree, register it, and run the project's setup
 * script, streaming progress through `emit` (`started`, `log`,
 * `worktree_created`, `error`). A failed setup script is reported but
 * still returns the worktree, matching the route's long-standing
 * behavior; only a failed `git worktree add` returns an exit code.
 * `createdBranch` tells callers that roll back whether the branch is theirs
 * to delete.
 */
export async function runWorktreeCreate(
  project: Project,
  plan: WorktreeCreatePlan,
  emit: (obj: Record<string, unknown>) => void
): Promise<{ worktree: Worktree; createdBranch: boolean } | { exitCode: number }> {
  const { name, branch, baseBranch, targetPath } = plan;
  await fs.mkdir(projectWorktreesDir(project.id), { recursive: true });
  emit({ type: "started", name, branch });

  // Resolve baseBranch to a concrete ref. Prefer `origin/<branch>` so a new
  // worktree starts from the up-to-date remote tip even when local HEAD is
  // behind. Fall back to the local ref (and ultimately local HEAD) if the
  // fetch fails or the remote tracking ref is unavailable.
  const candidateBase = baseBranch ?? (await resolveDefaultBranch(project.path));
  const resolvedBase = await resolveBaseRef(project, candidateBase, emit);

  // Does the requested branch already exist?
  const branchExists =
    (await runGitExitCode(project.path, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${branch}`,
    ])) === 0;

  const args = branchExists
    ? ["worktree", "add", targetPath, branch]
    : ["worktree", "add", "-b", branch, targetPath, resolvedBase ?? ""];

  emit({ type: "log", stream: "stdout", text: `git ${args.join(" ")}\n` });

  const gitExit = await runStreamed(
    "git",
    args,
    project.path,
    (chunk, stream) => emit({ type: "log", stream, text: chunk })
  );

  if (gitExit !== 0) {
    emit({
      type: "error",
      text: `git worktree add failed (exit ${gitExit})`,
    });
    return { exitCode: gitExit };
  }

  const worktree = await addWorktree({
    projectId: project.id,
    name,
    path: targetPath,
    branch,
    isMain: false,
  }, { adoptDiscovered: true });

  emit({ type: "worktree_created", worktree });
  // Notify other clients (sidebar in another window) that a new worktree
  // exists. The in-stream `worktree_created` above is the per-tab signal
  // for the worktree picker that initiated the create (issue #210).
  emitWorktreeAdded(project.id, worktree);

  const scripts = await resolveProjectScripts(project.path);
  if (scripts.setup.length > 0) {
    const codingAgentDir = path.join(targetPath, ".coding-agent");
    await fs.mkdir(codingAgentDir, { recursive: true });
    const setupLogPath = path.join(codingAgentDir, "setup.log");

    emit({
      type: "log",
      stream: "stdout",
      text: `Running ${formatScriptLabels(scripts.setup)}\n`,
    });

    const { exitCode, timedOut } = await runScriptCommands(
      scripts.setup,
      targetPath,
      buildScriptEnv({ project, worktree }),
      setupLogPath,
      (chunk, stream) => emit({ type: "log", stream, text: chunk })
    );

    const updated = await updateWorktree(worktree.id, {
      setupRanAt: new Date().toISOString(),
      setupExitCode: timedOut ? -1 : exitCode,
      setupLogPath,
    });
    // Sidebar in other windows watches for `worktree_updated` to drop the
    // "running setup" indicator without polling (issue #210). Prefer the
    // persisted record; fall back to a synthesized copy so the event
    // still carries the new fields if persistence failed.
    emitWorktreeUpdated(
      project.id,
      updated ?? {
        ...worktree,
        setupRanAt: new Date().toISOString(),
        setupExitCode: timedOut ? -1 : exitCode,
        setupLogPath,
      }
    );

    if (timedOut) {
      emit({
        type: "error",
        text: `setup timed out after ${SETUP_TIMEOUT_MS / 1000}s`,
      });
    } else if (exitCode !== 0) {
      emit({
        type: "error",
        text: `setup exited with ${exitCode}`,
      });
    }
  } else {
    emit({
      type: "log",
      stream: "stdout",
      text: "No setup script found, skipping setup.\n",
    });
  }

  const final = await getWorktree(project.id, worktree.id);
  return { worktree: final ?? worktree, createdBranch: !branchExists };
}

/**
 * Undo `runWorktreeCreate` for a worktree nobody has used yet (e.g. the
 * first session of a new task failed to start): remove the checkout, the
 * branch when this create made it, and the registry row.
 */
export async function rollbackWorktreeCreate(
  project: Project,
  worktree: Worktree,
  createdBranch: boolean
): Promise<void> {
  // Creation publishes the checkout before the first task session starts.
  // A different Controller may already be using it when startup fails.
  const conflict = await withIdleWorktree(project, worktree.id, async (current) => {
    if (current.path !== worktree.path || current.branch !== worktree.branch || current.isMain) {
      throw new Error("Worktree changed since creation");
    }
    const removeExit = await runGitExitCode(project.path, ["worktree", "remove", "--force", worktree.path]);
    if (removeExit !== 0 && existsSync(worktree.path)) {
      await fs.rm(worktree.path, { recursive: true, force: true });
    }
    if (createdBranch && worktree.branch) {
      await runGitExitCode(project.path, ["branch", "-D", worktree.branch]);
    }
    await purgeWorktree(worktree.id);
    await removeTerminalTabsForWorktree(project.id, worktree.id);
    emitWorktreeRemoved(project.id, worktree.id);
  });
  if (conflict) console.warn(`[tasks] Skipping rollback of ${worktree.name}: ${conflict.error}`);
}

worktreesRouter.delete(
  "/:projectId/worktrees/:worktreeId",
  async (req, res) => {
    const project = await getProject(req.params.projectId);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    const worktree = await getWorktree(project.id, req.params.worktreeId);
    if (!worktree) {
      res.status(404).json(
        await worktreeNotFoundPayload(project.id, req.params.worktreeId)
      );
      return;
    }
    if (worktree.isMain) {
      res.status(400).json({ error: "cannot delete main worktree" });
      return;
    }
    if (worktree.presence === "removed") {
      res.status(409).json({ error: "worktree was already removed" });
      return;
    }
    await deleteWorktree(project, worktree.id, req, res);
  }
);

/** Keep the deletion lease through checkout, branch and registry cleanup. */
async function withIdleWorktree(
  project: Project,
  worktreeId: string,
  remove: (worktree: Worktree, sessions: SessionState[]) => Promise<void>,
): Promise<{ error: string; activeSessionIds?: string[] } | undefined> {
  const release = await claimWorktreeDeletion(worktreeId);
  if (!release) return { error: "worktree removal in progress" };
  try {
    // A concurrent delete may have completed since the initial lookup.
    const worktree = await getWorktree(project.id, worktreeId);
    if (!worktree) return { error: "worktree was already removed" };
    const runs = await liveWorktreeRuns(worktree.id);
    const activeIds = new Set(runs.filter(Boolean));
    const sessions = await getSessions(worktree.path, true);
    for (const { id } of sessions) {
      if (getSessionRuntime(id).active || await hasLiveSessionRunLease(id)) activeIds.add(id);
    }
    if (runs.length || activeIds.size) {
      return { error: "worktree has active sessions", activeSessionIds: [...activeIds] };
    }
    await remove(worktree, sessions);
  } finally {
    await release();
  }
}

async function deleteWorktree(project: Project, worktreeId: string, req: Request, res: Response) {
  const conflict = await withIdleWorktree(project, worktreeId, async (worktree, sessions) => {
    if (worktree.origin === "external") {
      const runningMonitorIds = sessions.flatMap((session) =>
        listMonitors(session.id).filter((monitor) => monitor.status === "running").map((monitor) => monitor.id)
      );
      if (runningMonitorIds.length > 0) {
        res.status(409).json({ error: "worktree has running processes", runningMonitorIds });
        return;
      }
      const runningTabs = (await getTerminalTabs(project.id, worktree.id))
        .some((tab) => ptyManager.isCommandRunning(`${project.id}:${worktree.id}:${tab.id}`));
      if (runningTabs) {
        res.status(409).json({ error: "worktree has running processes" });
        return;
      }
      await preserveUsage(worktree);
      await removeWorktree(worktree.id);
      await removeTerminalTabsForWorktree(project.id, worktree.id);
      const removed = await getWorktree(project.id, worktree.id);
      if (removed) emitWorktreeUpdated(project.id, removed);
      res.json({ ok: true });
      return;
    }

    // Issue #332: a paused worktree (no active session, no running PTY)
    // can still carry uncommitted changes. The previous version called
    // `git worktree remove --force` and then `fs.rm --recursive`, which
    // would silently destroy any of those changes. Refuse the delete by
    // default; require `?force=1` and (for dirty worktrees) a successful
    // archive script run before destructive removal.
    const forceParam = getQueryString(req.query.force);
    const forceDelete = forceParam === "1" || forceParam === "true";

    // Always compute dirty status so we can show the file list in
    // every error path. Skipping the check when `?force=1` is set
    // would hide the very state we need to gate the destructive
    // removal on.
    const dirtyFiles = await listDirtyFiles(worktree.path);
    if (dirtyFiles.length > 0 && !forceDelete) {
      res.status(409).json({
        error: "worktree has uncommitted changes; pass ?force=1 to delete",
        dirtyFiles,
      });
      return;
    }

    const runningMonitorIds = sessions.flatMap((session) =>
      listMonitors(session.id).filter((monitor) => monitor.status === "running").map((monitor) => monitor.id)
    );
    const runningTerminalIds = (await getTerminalTabs(project.id, worktree.id))
      .filter((tab) => ptyManager.isCommandRunning(`${project.id}:${worktree.id}:${tab.id}`))
      .map((tab) => tab.id);
    if (runningMonitorIds.length > 0 || runningTerminalIds.length > 0) {
      res.status(409).json({ error: "worktree has running processes", runningMonitorIds, runningTerminalIds });
      return;
    }
    ptyManager.killByPrefix(`${project.id}:${worktree.id}:`);

    const scripts = await resolveProjectScripts(project.path);
    if (scripts.archive.length > 0) {
      const codingAgentDir = path.join(worktree.path, ".coding-agent");
      await fs.mkdir(codingAgentDir, { recursive: true });
      const archiveLogPath = path.join(codingAgentDir, "archive.log");
      const { exitCode, timedOut } = await runScriptCommands(
        scripts.archive,
        worktree.path,
        buildScriptEnv({ project, worktree }),
        archiveLogPath,
        (chunk, stream) => {
          if (stream === "stderr") process.stderr.write(chunk);
        }
      );
      if (timedOut) {
        res.status(500).json({ error: `archive timed out after ${SETUP_TIMEOUT_MS / 1000}s` });
        return;
      }
      if (exitCode !== 0) {
        res.status(500).json({ error: `archive exited with ${exitCode}` });
        return;
      }
    } else if (dirtyFiles.length > 0) {
      // Force-deleting a dirty worktree without an archive script
      // configured would still destroy uncommitted changes — we already
      // persisted `dirtyFiles` for the caller but we have no recovery
      // path. Refuse rather than proceed.
      res.status(409).json({
        error:
          "worktree has uncommitted changes and no archive script is configured; configure archive.sh or commit/stash the changes before deleting",
        dirtyFiles,
      });
      return;
    }

    await preserveUsage(worktree);

    // Remove via git first. Only pass `--force` when we knowingly
    // bypassed the dirty-check (i.e. the caller passed `?force=1` and
    // archive.sh already captured the state). For a normal clean
    // delete, let git refuse — that gives us an early signal that
    // something else (a concurrent write, a stale status) dirtied the
    // tree between our check and now.
    const gitArgs = forceDelete
      ? ["worktree", "remove", "--force", worktree.path]
      : ["worktree", "remove", worktree.path];
    const gitExit = await runGitExitCode(project.path, gitArgs);
    if (gitExit !== 0) {
      // Git refused to remove the worktree. The most common cause is
      // that the tree became dirty between our `git status` check
      // and now (e.g. the archive script created a log file inside
      // the worktree, or the user wrote a file mid-request).
      //
      // We only fall back to a recursive `fs.rm` when the caller has
      // already accepted that destructive removal via `?force=1` — and
      // in that case we also pass `--force` to git above, so this
      // branch shouldn't normally fire. The two guards (gate at the
      // top + force flag here) keep the previous footgun from coming
      // back: a non-force delete can never trigger `fs.rm`, which is
      // exactly the silent-destruction the dirty check exists to
      // prevent.
      if (!forceDelete) {
        res.status(409).json({
          error:
            "worktree became dirty between the status check and the delete; refuse rather than recursively rm. Re-issue with ?force=1 after archiving.",
          dirtyFiles: await listDirtyFiles(worktree.path),
        });
        return;
      }
      // Force-delete: git still failed for some other reason (the
      // worktree entry was already gone, git crashed, etc.). Fall
      // back to `fs.rm` only because the caller explicitly opted
      // into destructive removal via `?force=1`.
      if (existsSync(worktree.path)) {
        await fs.rm(worktree.path, { recursive: true, force: true });
      }
    } else if (existsSync(worktree.path)) {
      // Git succeeded but left the directory behind (rare — usually
      // only happens if the directory is on a different filesystem).
      // Same fallback policy as above: only the force path may rm.
      if (forceDelete) {
        await fs.rm(worktree.path, { recursive: true, force: true });
      }
    }

    await removeWorktree(worktree.id);
    await removeTerminalTabsForWorktree(project.id, worktree.id);
    const removed = await getWorktree(project.id, worktree.id);
    if (removed) emitWorktreeUpdated(project.id, removed);
    res.json({ ok: true });
  });
  if (conflict) res.status(409).json(conflict);
}

/*
 * Restore a previously-archived (soft-removed) worktree back to the
 * sidebar. The directory on disk is NOT touched — the registry row
 * flips from `presence: "removed"` to `presence: "active"` and the
 * worktree reappears in the next `GET /worktrees` response (default
 * response, since the new state is no longer `removed`).
 *
 * The user normally reaches this from the dedicated archive view's
 * "Unarchive" action. The flow is intentionally minimal: no setup
 * script runs, no pull, no PTY management — the worktree is treated
 * as a recoverable row, not as a worktree that just got created.
 *
 * Responses:
 *   200 with the restored worktree on success
 *   404 when the worktree id is unknown to this project
 *   409 when the worktree is not in the archived state
 */
worktreesRouter.post(
  "/:projectId/worktrees/:worktreeId/restore",
  async (req, res) => {
    const project = await getProject(req.params.projectId);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    // The default `getProjectWorktrees` response hides removed
    // worktrees (the archive view's whole reason to exist), but the
    // restore path needs to find the row in its archived state.
    // Opt in here so we can distinguish "no such id" (404) from
    // "row exists, but isn't archived" (409).
    const worktrees = await getProjectWorktrees(project.id, {
      includeRemoved: true,
    });
    const existing = worktrees.find((w) => w.id === req.params.worktreeId);
    if (!existing) {
      res.status(404).json(
        await worktreeNotFoundPayload(project.id, req.params.worktreeId)
      );
      return;
    }
    if (existing.presence !== "removed") {
      res.status(409).json({
        error: "worktree is not archived; nothing to restore",
        presence: existing.presence ?? "active",
      });
      return;
    }
    const restored = await restoreWorktree(existing.id);
    if (!restored) {
      // Lost a race: another caller already restored or removed the
      // row. Re-read so the client can reconcile against the truth.
      const current = (await getProjectWorktrees(project.id, { includeRemoved: true }))
        .find((w) => w.id === req.params.worktreeId);
      res.status(409).json({
        error: current
          ? `worktree is now ${current.presence ?? "active"}; refresh and retry`
          : "worktree no longer exists",
      });
      return;
    }
    // Mirror the canonical updated row to other windows so the
    // sidebar in another tab re-inserts the worktree without a poll.
    emitWorktreeUpdated(project.id, restored);
    res.json({ worktree: restored });
  }
);

/*
 * Hard-delete an archived worktree. The user has already explicitly
 * confirmed the consequences in the UI (a typed "delete" prompt plus
 * a destructive button label). The route:
 *
 *   1. Refuses to touch the project's main worktree, even if it has
 *      somehow been marked `removed`. The main row is structural and
 *      losing it would orphan the rest of the project.
 *   2. Refuses to purge a worktree that is still `active` — users who
 *      want to hard-delete a live worktree must archive it first, so
 *      the soft-archive remains the default. This keeps "removed"
 *      as the single state where "delete forever" is meaningful.
 *   3. Tears down the on-disk side: every session/event file under
 *      `projectStoreDir(worktree.path)`, the per-worktree terminal
 *      tabs entry, and the per-session runtime record. The
 *      worktree's actual checkout on disk (if it still exists) is
 *      left alone — restoring from a clone is up to the user.
 *   4. Removes the registry row last, after the cleanup, so a
 *      failure mid-cleanup leaves the archive row intact and the
 *      user can retry.
 *
 * Responses:
 *   200 on success
 *   400 when called on the main worktree
 *   404 when the worktree id is unknown
 *   409 when the worktree is not in the archived state
 */
worktreesRouter.delete(
  "/:projectId/worktrees/:worktreeId/purge",
  async (req, res) => {
    const project = await getProject(req.params.projectId);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    // Same opt-in as the restore route: a removed worktree is the
    // only kind the purge will accept, and the default response
    // hides them.
    const worktrees = await getProjectWorktrees(project.id, {
      includeRemoved: true,
    });
    const worktree = worktrees.find((w) => w.id === req.params.worktreeId);
    if (!worktree) {
      res.status(404).json(
        await worktreeNotFoundPayload(project.id, req.params.worktreeId)
      );
      return;
    }
    if (worktree.isMain) {
      res.status(400).json({ error: "cannot purge the main worktree" });
      return;
    }
    if (worktree.presence !== "removed") {
      res.status(409).json({
        error: "worktree is not archived; archive it first to enable permanent deletion",
        presence: worktree.presence ?? "active",
      });
      return;
    }

    // Tear down the on-disk side first so a partial failure leaves
    // the registry row in a state the user can retry from.
    try {
      await preserveUsage(worktree);
      await purgeWorktreeArtifacts(project, worktree);
    } catch (err) {
      console.error(
        `Failed to purge artifacts for archived worktree ${worktree.id}:`,
        err,
      );
      res.status(500).json({
        error: `failed to clean up worktree artifacts: ${(err as Error).message}`,
      });
      return;
    }

    const removed = await purgeWorktree(worktree.id);
    if (!removed) {
      // The row was already gone — probably a concurrent purge.
      // The artifacts are still cleaned up; just return 200 so the
      // client stops waiting.
      res.json({ ok: true, alreadyGone: true });
      return;
    }
    // Tell the archive view in any open window to drop the row. A
    // dedicated `worktree_removed` event was already emitted on the
    // initial soft-archive, but the same id arriving again is a
    // cheap, idempotent refresh.
    emitWorktreeRemoved(project.id, worktree.id);
    res.json({ ok: true });
  }
);

// --- helpers ---

/**
 * List the dirty files in a worktree (modified, staged, or untracked)
 * relative to its HEAD. Used by the DELETE route (issue #332) to refuse
 * deletes that would destroy uncommitted work.
 *
 * Files under `.coding-agent/` (the orchestrator's own per-worktree
 * scratch directory — `setup.log`, `archive.log`, session focus
 * sidecars, etc.) are excluded from the result. We always write those
 * files there for lack of a better home, and projects that don't
 * gitignore `.coding-agent/` would otherwise see Controller's own
 * bookkeeping as uncommitted user changes. `git status --porcelain`
 * has no clean flag for this, so we filter the parsed output. The
 * matching `git add` exclusion lives in `server/routes/sessions.ts`.
 *
 * Returns an empty array when the worktree is clean, when the directory
 * doesn't exist yet, or when `git status` can't be read for any reason
 * — we deliberately do NOT silently treat those as "dirty" because that
 * would block legitimate deletes. The first two are non-dirty (clean
 * absent directory or a brand-new worktree); only the last case is
 * ambiguous, and we'd rather risk letting the user delete a worktree
 * whose git status we couldn't read than refusing every delete when
 * git is misbehaving.
 */
export async function listDirtyFiles(cwd: string): Promise<string[]> {
  if (!existsSync(cwd)) return [];
  const output = await runGitCapture(cwd, [
    "status",
    "--porcelain",
    "--ignore-submodules=dirty",
    "--untracked-files=all",
  ]);
  if (!output) return [];
  return output
    .split("\n")
    .map((line) => line.replace(/^\s*\S+\s+/, "").trim())
    .filter((file) => file && !isControllerOwnedPath(file));
}

/**
 * `true` for paths the orchestrator itself writes inside the
 * worktree (currently just `.coding-agent/`). Keep in sync with the
 * `git add` exclusion in `server/routes/sessions.ts:257` and the
 * `git diff` exclusion at `server/routes/sessions.ts:279`.
 */
function isControllerOwnedPath(relativePath: string): boolean {
  const normalized = relativePath.replace(/^\.\//, "");
  if (normalized === ".coding-agent") return true;
  if (normalized.startsWith(".coding-agent/")) return true;
  return false;
}

/**
 * Tear down every per-worktree side that Controller owns, in service
 * of the hard-delete ("Delete forever") action exposed by the
 * archive view. The function is intentionally narrow — it touches
 * only Controller-owned storage, never the user's actual worktree
 * checkout on disk. The user can `git worktree remove` that
 * themselves once the orchestrator's bookkeeping is gone.
 *
 * Order matters: we stop monitors first so a half-done cleanup
 * never leaves a child process pointing at a registry row we
 * already removed. Then we drop the per-worktree terminal tabs,
 * the per-worktree Controller-owned store directory (sessions,
 * events, attachments), and finally clear the in-memory session
 * runtime state for every session that used to live there.
 *
 * Failures are wrapped in a single try/catch by the caller so we
 * can return a useful error to the UI; partial cleanup is the
 * goal (best effort), not an atomic transaction.
 */
async function purgeWorktreeArtifacts(
  project: { id: string; path: string },
  worktree: Worktree,
): Promise<void> {
  // 1. Per-session monitors: each monitor references a session id
  //    and lives in an in-process map. Walking the worktree's
  //    session list before we delete the directory gives us the
  //    ids we need to reap.
  for (const session of await getSessions(worktree.path).catch(() => [])) {
    stopMonitorsForSession(session.id);
    // The runtime map is keyed by session id. The in-memory record
    // for a session whose disk artifact just got deleted is now
    // orphaned — drop it so a later `getSessionRuntime` call
    // doesn't see a phantom "active" state.
    clearSessionRuntime(session.id);
  }

  // 2. Per-worktree terminal tabs. The function already short-circuits
  //    when the registry has no row for the worktree, so it's safe to
  //    call unconditionally.
  await removeTerminalTabsForWorktree(project.id, worktree.id);

  // 3. Per-worktree Controller-owned storage. `projectStoreDir` is
  //    always under the Controller home (keyed by the worktree's
  //    absolute path) and never lives in the user's working tree,
  //    so the path is by definition Controller-owned. Two worktrees
  //    in different projects that happen to share a path (rare;
  //    usually only happens across projects sharing a single repo)
  //    would resolve to the same store dir; deleting it is still
  //    correct because the registry row for *this* worktree is
  //    about to vanish, and the other project's row keeps the
  //    shared path alive in its own registry.
  const storeDir = projectStoreDir(worktree.path);
  if (existsSync(storeDir)) {
    await fs.rm(storeDir, { recursive: true, force: true });
  }
}

function formatScriptLabels(commands: ProjectScriptCommand[]): string {
  const labels = new Set(commands.map((command) => command.label));
  return Array.from(labels).join(", ");
}

/** Run terminals (from run.sh) whose foreground command is still running. */
async function runningServerTerminalIds(projectId: string, worktreeId: string): Promise<string[]> {
  const tabs = await getTerminalTabs(projectId, worktreeId);
  return tabs
    .filter((tab) => tab.id === RUN_TERMINAL_ID || tab.id.startsWith("run-"))
    .filter((tab) => ptyManager.isCommandRunning(`${projectId}:${worktreeId}:${tab.id}`))
    .map((tab) => tab.id);
}

const RUN_STATE_POLL_MS = 250;
const RUN_STATE_TIMEOUT_MS = 5_000;

/*
 * A server starts or exits shortly after its keystrokes land, so wait for the
 * expected state before telling clients to refetch. On timeout, announce
 * anyway so the sidebar reflects whatever state the server reached.
 */
function announceRunStateChange(projectId: string, worktree: Worktree, running: boolean): void {
  void (async () => {
    const deadline = Date.now() + RUN_STATE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const isRunning = (await runningServerTerminalIds(projectId, worktree.id)).length > 0;
      if (isRunning === running) break;
      await new Promise((resolve) => setTimeout(resolve, RUN_STATE_POLL_MS));
    }
    emitWorktreeUpdated(projectId, worktree);
  })().catch((err) => {
    console.error(`Failed to announce run state for worktree ${worktree.id}:`, err);
  });
}
