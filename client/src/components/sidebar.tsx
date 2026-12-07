import { ServerIndicator } from "./server-indicator";
import { useState, useEffect, useCallback, useRef } from "react";
import {
  PenSquare,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Pause,
  Play,
  ChevronDown,
  ChevronRight,
  Settings,
  Trash2,
  Pencil,
  Archive,
  Loader2,
  RotateCw,
  AlertTriangle,
  HelpCircle,
  Compass,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { PullRequestBadge } from "@/components/PullRequestBadge";
import {
  fetchSessions,
  fetchProjectSessionSummaries,
  fetchRuntimeSnapshot,
  fetchWorktrees,
  deleteProject,
  deleteWorktree,
  archiveSession,
  fetchArchiveBlockers,
  updateSessionTitle,
  fetchWorktreeSetupLog,
  runWorktreeSetup,
  runProjectScript,
  stopProjectScript,
  type Project,
  type SessionSummary,
  type Worktree,
  type WorktreeSetupEvent,
  type ArchiveBlocker,
  type RuntimeSnapshot,
  type TaskView,
} from "../api.ts";
import { TaskQueue } from "@/components/task-queue";
import { SessionProviderIcon } from "@/components/provider-icon";
import {
  groupSessionsByParent,
  isSubtreeExpandedByDefault,
} from "../lib/parent-child.ts";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  DialogClose,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { DOCS_URL } from "@/lib/links";
import { SidebarRefreshQueue, type SidebarRefreshScopes } from "../lib/sidebar-refresh-queue.ts";

const SESSION_BATCH_SIZE = 5;

/**
 * Compare two worktree rows for sidebar display. Removed worktrees
 * used to be rendered inline as a "kept for history" row; with the
 * dedicated archive view they are filtered out at the data layer
 * before the comparator ever runs, so this helper now only orders
 * active + missing rows. The rank helper is kept around (with a
 * `removed` branch returning 2) so a future caller that does opt
 * to render removed rows again doesn't have to re-derive the
 * ordering.
 */
function compareWorktrees(a: Worktree, b: Worktree): number {
  const rank = (worktree: Worktree) => {
    if (worktree.isMain) return 0;
    return worktree.presence === "removed" ? 2 : 1;
  };
  return rank(a) - rank(b) || a.name.localeCompare(b.name);
}

interface SidebarProps {
  projects: Project[];
  activeProjectId: string | null;
  activeWorktreeId?: string;
  activeSessionId?: string;
  onSelectSession: (
    projectId: string,
    sessionId: string,
    worktreeId?: string,
  ) => void;
  onNewThread: (projectId: string, worktreeId?: string) => void;
  /** Open the worktree's PR tab, keeping the current session when already there. */
  onOpenPullRequest: (projectId: string, worktreeId: string, fallbackSessionId?: string) => void;
  onNewProject: () => void;
  onEditProject: (projectId: string) => void;
  onProjectsChanged: () => void;
  onSettings: () => void;
  /**
   * Open the dedicated archive view for a project. Surfaced as a
   * "Show archived" link under the worktree list so the user has a
   * discoverable route to soft-archived worktrees that are no
   * longer rendered in the sidebar.
   */
  onShowArchived: (projectId: string) => void;
  /** Confirm before deleting the active editor's project or worktree. */
  onBeforeRemove?: (target: { projectId: string; worktreeId?: string }) => boolean;
  /* Active tasks for the queue (design §4). */
  tasks: TaskView[];
  boardOpen: boolean;
  onOpenBoard: () => void;
  onOpenTask: (task: TaskView) => void;
  onMarkTaskDone: (task: TaskView) => void;
  onOpenTaskPullRequest: (task: TaskView) => void;
  /* Open (creating on first use) the project's coordinator session. */
  onOpenCoordinator: (projectId: string) => void;
  /* Bumped by App to force a full sidebar reload. */
  refreshKey?: number;
  // The scopes that need re-fetching, accumulated by App.tsx across
  // the 50 ms debounce window. The sidebar fans out into one
  // targeted refresh per scope instead of re-walking every worktree
  // in every project on every event. With many worktrees the old
  // "always reload everything" behavior saturated the server with
  // parallel `GET /sessions?worktreeId=…` requests.
  //
  // Publishing every scope (not just the last event) matters because
  // a burst that lands within the debounce window can touch multiple
  // distinct targets — e.g. a session added in worktree A and a session
  // update in worktree B. Publishing only the last event would drop
  // A's update; the accumulated list preserves it. `counter` is
  // monotonic so the sidebar effect re-fires on identical payloads.
  // `null` before the first event.
  pendingProjectRefreshes?: {
    counter: number;
    sessions: Array<{ projectId: string; worktreeId: string }>;
    worktrees: string[];
    hasProjectEvent: boolean;
  } | null;
}

interface WorktreeWithSessions extends Worktree {
  sessions: SessionSummary[];
  isExpanded: boolean;
}

interface ProjectWithWorktrees extends Project {
  worktrees: WorktreeWithSessions[];
  isExpanded: boolean;
}

function worktreeVisibilityKey(projectId: string, worktreeId: string): string {
  return `${projectId}:${worktreeId}`;
}

// The destructive confirm button used by the project and worktree delete
// dialogs. When `loading` is true the label is swapped for a spinner and
// the button is disabled so the user can't double-click while the
// destructive request is in flight. `label` lets the caller swap the
// default "Delete" text (e.g. "Force delete" when the worktree has
// uncommitted changes — issue #332). Exported for unit testing.
export function DestructiveConfirmButton({
  loading,
  onClick,
  label,
}: {
  loading: boolean;
  onClick: () => void;
  label?: string;
}) {
  return (
    <Button variant="destructive" onClick={onClick} disabled={loading}>
      {loading ? (
        <>
          <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
          Deleting…
        </>
      ) : (
        label ?? "Delete"
      )}
    </Button>
  );
}

/*
 * The project's coordinator, pinned as the first entry of an expanded
 * project (design §4). Opening it creates the coordinator on first use.
 */
function CoordinatorEntry({
  active,
  running,
  needsAttention,
  onOpen,
}: {
  active: boolean;
  running: boolean;
  needsAttention: boolean;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      data-testid="sidebar-coordinator"
      className={cn(
        "flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-colors",
        active
          ? "bg-sidebar-accent text-sidebar-foreground"
          : "text-sidebar-foreground/80 hover:bg-sidebar-accent",
      )}
    >
      <Compass className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate text-left">Coordinator</span>
      {needsAttention ? (
        <span className="h-2 w-2 shrink-0 rounded-full bg-amber-500" aria-label="Needs attention" />
      ) : running ? (
        <Loader2 className="h-3 w-3 shrink-0 animate-spin text-muted-foreground" aria-label="Running" />
      ) : null}
    </button>
  );
}

// Footer row of the sidebar: Settings button on the left, a help link
// to the public docs site on the right. Extracted from the main
// Sidebar so the link can be unit-tested without rendering the whole
// tree (which fans out to the projects API).
export function SidebarBottomBar({ onSettings }: { onSettings: () => void }) {
  return (
    <div className="flex items-center p-3">
      <button
        data-testid="sidebar-settings"
        onClick={onSettings}
        className="flex w-full items-center gap-3 rounded-md px-3 py-2 text-sm text-sidebar-foreground hover:bg-sidebar-accent transition-colors"
      >
        <Settings className="h-4 w-4" />
        <span>Settings</span>
      </button>
      <a
        href={DOCS_URL}
        target="_blank"
        rel="noreferrer"
        data-testid="sidebar-help"
        aria-label="Open Controller docs in browser"
        className="ml-auto flex h-8 w-8 items-center justify-center rounded-md text-sidebar-foreground hover:bg-sidebar-accent transition-colors"
      >
        <HelpCircle className="h-4 w-4" />
      </a>
    </div>
  );
}

export function Sidebar({
  projects,
  activeProjectId,
  activeWorktreeId,
  activeSessionId,
  onSelectSession: selectSession,
  onNewThread: createThread,
  onOpenPullRequest: openPullRequest,
  onNewProject,
  onEditProject,
  onShowArchived: showArchived,
  onProjectsChanged,
  onSettings,
  onBeforeRemove,
  tasks,
  boardOpen,
  onOpenBoard,
  onOpenTask,
  onMarkTaskDone,
  onOpenTaskPullRequest,
  onOpenCoordinator: openCoordinator,
  refreshKey,
  pendingProjectRefreshes,
}: SidebarProps) {
  const onSelectSession: SidebarProps["onSelectSession"] = (...args) => { selectSession(...args); setManagedProjectId(null); };
  const onNewThread: SidebarProps["onNewThread"] = (...args) => { createThread(...args); setManagedProjectId(null); };
  const onOpenPullRequest: SidebarProps["onOpenPullRequest"] = (...args) => { openPullRequest(...args); setManagedProjectId(null); };
  const onShowArchived: SidebarProps["onShowArchived"] = (...args) => { showArchived(...args); setManagedProjectId(null); };
  const onOpenCoordinator: SidebarProps["onOpenCoordinator"] = (...args) => { openCoordinator(...args); setManagedProjectId(null); };
  const [managedProjectId, setManagedProjectId] = useState<string | null>(null);
  const [projectData, setProjectData] = useState<ProjectWithWorktrees[]>([]);
  const [archivedIds, setArchivedIds] = useState<Set<string>>(new Set());
  const [activeSessionIds, setActiveSessionIds] = useState<Set<string>>(
    new Set(),
  );
  // Sessions whose agent has paused on a user-input request or has
  // at least one pending tool approval. The runtime map reports this
  // independently of `active` (Claude's structured-input pause kills
  // the child process, so the session is `active: false` but still
  // needs the user's attention). Drives the coordinator's attention dot.
  const [awaitingInputSessionIds, setAwaitingInputSessionIds] = useState<
    Set<string>
  >(new Set());
  const [persistedAttentionReady, setPersistedAttentionReady] = useState(false);
  const [visibleSessionCounts, setVisibleSessionCounts] = useState<
    Record<string, number>
  >({});
  // Issue #351: parents whose children-subtree is currently
  // expanded. The set is keyed by parent id; a parent with no
  // entry is collapsed (or auto-expanded on first render via
  // `isSubtreeExpandedByDefault`). The state is per-component
  // instance — the sidebar starts fresh on every mount.
  const [expandedSubtreeIds, setExpandedSubtreeIds] = useState<
    Set<string>
  >(new Set());
  const toggleSubtree = (parentId: string, currentlyExpanded: boolean) => {
    setExpandedSubtreeIds((prev) => {
      const next = new Set(prev);
      const collapsedKey = `__collapsed__${parentId}`;
      next.delete(parentId);
      next.delete(collapsedKey);
      if (currentlyExpanded) next.add(collapsedKey);
      else next.add(parentId);
      return next;
    });
  };
  const [confirmArchiveSession, setConfirmArchiveSession] = useState<{
    projectId: string;
    sessionId: string;
    worktreeId: string;
  } | null>(null);
  const [archiveBlockersBySession, setArchiveBlockersBySession] = useState<
    Record<string, ArchiveBlocker[]>
  >({});
  const [checkingArchiveIds, setCheckingArchiveIds] = useState<Set<string>>(
    new Set(),
  );
  const [archivingSession, setArchivingSession] = useState(false);

  const describeArchiveBlockers = (blockers: ArchiveBlocker[]): string =>
    blockers
      .map((blocker) => {
        switch (blocker.kind) {
          case "live-agent":
            return blocker.message || "agent is running";
          case "awaiting-input":
            return blocker.message || "session is waiting for input";
          case "queued-messages":
            return `${blocker.count} queued message${blocker.count === 1 ? "" : "s"}`;
          case "active-monitors":
            return `${blocker.count} active monitor${blocker.count === 1 ? "" : "s"}`;
          case "live-children":
            return `${blocker.count} child session${blocker.count === 1 ? " has" : "s have"} unfinished work`;
        }
      })
      .join(", ");

  const loadArchiveBlockers = async (
    projectId: string,
    sessionId: string,
    worktreeId: string,
  ): Promise<ArchiveBlocker[]> => {
    setCheckingArchiveIds((prev) => new Set(prev).add(sessionId));
    try {
      const blockers = await fetchArchiveBlockers(
        projectId,
        sessionId,
        worktreeId,
      );
      setArchiveBlockersBySession((prev) => ({
        ...prev,
        [sessionId]: blockers,
      }));
      return blockers;
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Failed to check archive status",
      );
      return [{ kind: "live-agent", message: "Archive status is unknown" }];
    } finally {
      setCheckingArchiveIds((prev) => {
        const next = new Set(prev);
        next.delete(sessionId);
        return next;
      });
    }
  };

  const requestArchive = async (
    projectId: string,
    sessionId: string,
    worktreeId: string,
  ) => {
    const blockers = await loadArchiveBlockers(
      projectId,
      sessionId,
      worktreeId,
    );
    if (blockers.length > 0) {
      toast.error(`Cannot archive: ${describeArchiveBlockers(blockers)}`);
      return;
    }
    setConfirmArchiveSession({ projectId, sessionId, worktreeId });
  };
  const [confirmDeleteProjectId, setConfirmDeleteProjectId] = useState<
    string | null
  >(null);
  const [confirmDeleteWorktree, setConfirmDeleteWorktree] = useState<{
    projectId: string;
    worktreeId: string;
    name: string;
    origin?: "controller" | "external";
    // Issue #332: when the orchestrator refuses a delete because the
    // worktree has uncommitted changes, we keep the offending file
    // list on the confirm state so the dialog can show it and offer
    // a force-retry. `null` until the first delete attempt returns
    // 409 with `dirtyFiles`.
    dirtyFiles: string[] | null;
  } | null>(null);
  const [renameSession, setRenameSession] = useState<{
    projectId: string;
    worktreeId: string;
    sessionId: string;
  } | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [savingRename, setSavingRename] = useState(false);
  // Tracks destructive delete requests in flight so the matching confirm
  // dialog can disable both buttons, swap the label for a spinner, and
  // block dismissal until the request resolves. Mirrors `savingRename`.
  const [deletingProject, setDeletingProject] = useState(false);
  const [deletingWorktree, setDeletingWorktree] = useState(false);
  // Setup log dialog: shown when the user clicks the red `!` next to a
  // worktree. `running` is true while a re-run is in flight; `lines`
  // accumulates the live stream so the dialog becomes a small terminal.
  const [setupLog, setSetupLog] = useState<{
    projectId: string;
    projectName: string;
    worktreeId: string;
    worktreeName: string;
    loading: boolean;
    error: string | null;
    log: string | null;
    exitCode: number | null;
    ranAt: string | null;
    running: boolean;
    lines: string[];
    streamError: string | null;
  } | null>(null);
  const setupRunCancelRef = useRef<(() => void) | null>(null);

  const refreshActiveSessions = useCallback(async () => {
    // One bulk request replaces the previous per-session /runtime polling loop
    // (which issued N requests every 2s for every non-archived session).
    let snapshot: RuntimeSnapshot;
    try {
      snapshot = await fetchRuntimeSnapshot();
    } catch {
      // Keep the last known states and retry on the next poll.
      return;
    }
    const entries = snapshot.sessions;
    setPersistedAttentionReady(snapshot.persistedAttentionReady);
    setActiveSessionIds(
      new Set(entries.filter((entry) => entry.active).map((entry) => entry.sessionId)),
    );
    setAwaitingInputSessionIds(
      new Set(
        entries
          .filter((entry) => entry.awaitingInput)
          .map((entry) => entry.sessionId),
      ),
    );
  }, []);

  // Latest `projectData` mirror, kept in a ref so the targeted
  // refresh callbacks can read the current state at call time
  // without taking `projectData` as a dependency (which would
  // re-trigger the event effect on every state update). The ref
  // is updated synchronously after every render.
  const projectDataRef = useRef<ProjectWithWorktrees[]>(projectData);
  useEffect(() => {
    projectDataRef.current = projectData;
  }, [projectData]);
  // Navigation changes defaults for newly discovered worktrees, not the full refresh schedule.
  const activeLocationRef = useRef({ activeProjectId, activeWorktreeId });
  useEffect(() => {
    activeLocationRef.current = { activeProjectId, activeWorktreeId };
  }, [activeProjectId, activeWorktreeId]);

  const performLoadAll = useCallback(async () => {
    const activeId = activeLocationRef.current.activeProjectId;
    // Preserve project order and expanded state while each project's data arrives.
    setProjectData((prev) => projects.map((project) => {
      const existing = prev.find((item) => item.id === project.id);
      return {
        ...project,
        worktrees: existing?.worktrees ?? [],
        isExpanded: existing?.isExpanded ?? project.id === activeId,
      };
    }));

    const loadProject = async (project: Project): Promise<void> => {
      // The default `fetchWorktrees` response hides removed rows at
      // the server (see `getProjectWorktrees(projectId, …)`). The
      // client-side filter below is a belt-and-braces guard so a
      // mid-upgrade client (old server, new client) can never render
      // a removed worktree in the sidebar; the dedicated archive
      // view is the only surface that ever shows them.
      const worktrees = (await fetchWorktrees(project.id)).filter(
        (wt) => wt.presence !== "removed"
      );
      const summaries = await fetchProjectSessionSummaries(project.id);
      setProjectData((prev) => prev.map((current) => {
        if (current.id !== project.id) return current;
        const { activeProjectId, activeWorktreeId } = activeLocationRef.current;
        return {
          ...current,
          worktrees: worktrees.map((wt) => {
            const existing = current.worktrees.find((item) => item.id === wt.id);
            const isActiveWt = wt.id === activeWorktreeId ||
              (!activeWorktreeId && wt.isMain && project.id === activeProjectId);
            return {
              ...wt,
              sessions: (summaries[wt.id] ?? []).filter((s) => !archivedIds.has(s.id)),
              isExpanded: existing?.isExpanded ?? isActiveWt,
            } satisfies WorktreeWithSessions;
          }).sort(compareWorktrees),
        };
      }));
    };

    const active = projects.find((project) => project.id === activeId);
    const failures: unknown[] = [];
    if (active) {
      try { await loadProject(active); } catch (error) { failures.push(error); }
    }
    const remaining = projects.filter((project) => project.id !== activeId);
    let nextIndex = 0;
    await Promise.all(Array.from({ length: Math.min(3, remaining.length) }, async () => {
      while (nextIndex < remaining.length) {
        const project = remaining[nextIndex++];
        try { await loadProject(project); } catch (error) { failures.push(error); }
      }
    }));
    await refreshActiveSessions();
    if (failures.length) throw new AggregateError(failures, "Some sidebar projects failed to load");
  }, [projects, archivedIds, refreshActiveSessions]);

  const refreshWorktreeSessions = useCallback(
    async (projectId: string, worktreeId: string): Promise<void> => {
      let sessions: SessionSummary[];
      try {
        sessions = await fetchSessions(projectId, worktreeId);
      } catch {
        return;
      }
      const filtered = sessions.filter((s) => !archivedIds.has(s.id));
      setProjectData((prev) => {
        if (!prev.some((p) => p.id === projectId)) {
          return prev;
        }
        return prev.map((p) => {
          if (p.id !== projectId) return p;
          if (!p.worktrees.some((w) => w.id === worktreeId)) return p;
          return {
            ...p,
            worktrees: p.worktrees.map((w) =>
              w.id === worktreeId
                ? { ...w, sessions: filtered }
                : w,
            ),
          };
        });
      });
      // Refresh runtimes alongside the targeted refetch so a
      // session that just spawned or finished picks up its
      // active/awaiting flags without waiting for the next 2s
      // poll.
      refreshActiveSessions().catch(() => {});
    },
    [archivedIds, refreshActiveSessions],
  );

  const performTargetedRefresh = useCallback(async (scopes: SidebarRefreshScopes) => {
    // Project lists go first so a session event for a new worktree can
    // update the worktree added by the same batch.
    const newSessions: Array<{ projectId: string; worktreeId: string }> = [];
    const catchUpIds = new Set(scopes.catchUpProjects);
    const hydratedProjects = new Set<string>();
    const projectsToFetch = new Set([...scopes.projects, ...scopes.catchUpProjects]);
    for (const { projectId, worktreeId } of scopes.sessions) {
      const current = projectDataRef.current.find((p) => p.id === projectId);
      if (!current?.worktrees.some((w) => w.id === worktreeId)) {
        projectsToFetch.add(projectId);
      }
    }
    for (const projectId of projectsToFetch) {
      const before = projectDataRef.current.find((p) => p.id === projectId);
      const sourceProject = projects.find((p) => p.id === projectId);
      if (!sourceProject) continue;
      const beforeIds = new Set(before?.worktrees.map((w) => w.id) ?? []);
      const worktrees = await fetchWorktrees(projectId).catch(() => null);
      if (!worktrees) continue;
      // Navigation catch-up covers the whole project. Read its summaries
      // together so a large project does not rescan collisions per worktree.
      const summaries = catchUpIds.has(projectId)
        ? await fetchProjectSessionSummaries(projectId).catch(() => null)
        : null;
      if (summaries) hydratedProjects.add(projectId);
      const { activeProjectId, activeWorktreeId } = activeLocationRef.current;
      setProjectData((prev) => {
        const current = prev.find((p) => p.id === projectId);
        const project = current ?? {
          ...sourceProject,
          worktrees: [],
          isExpanded: projectId === activeProjectId,
        };
        const existing = new Map(project.worktrees.map((w) => [w.id, w]));
        const updated = {
          ...project,
          worktrees: worktrees.sort(compareWorktrees).map((wt) => ({
            ...wt,
            sessions: summaries
              ? (summaries[wt.id] ?? []).filter((session) => !archivedIds.has(session.id))
              : existing.get(wt.id)?.sessions ?? [],
            isExpanded: existing.get(wt.id)?.isExpanded ??
              (wt.id === activeWorktreeId ||
                (!activeWorktreeId && wt.isMain && projectId === activeProjectId)),
          })),
        };
        return current
          ? prev.map((p) => p.id === projectId ? updated : p)
          : [...prev, updated];
      });
      newSessions.push(...worktrees
        .filter((wt) => !hydratedProjects.has(projectId) &&
          (catchUpIds.has(projectId) || !beforeIds.has(wt.id)))
        .map((wt) => ({ projectId, worktreeId: wt.id })));
    }
    const seen = new Set<string>();
    for (const { projectId, worktreeId } of [...scopes.sessions, ...newSessions]) {
      if (hydratedProjects.has(projectId)) continue;
      const key = projectId + "\u0000" + worktreeId;
      if (seen.has(key)) continue;
      seen.add(key);
      await refreshWorktreeSessions(projectId, worktreeId);
    }
    if (hydratedProjects.size) refreshActiveSessions().catch(() => {});
  }, [projects, archivedIds, refreshActiveSessions, refreshWorktreeSessions]);

  // The queue instance survives renders; its workers use the latest callbacks.
  const workersRef = useRef({ performLoadAll, performTargetedRefresh });
  workersRef.current = { performLoadAll, performTargetedRefresh };
  const refreshQueueRef = useRef<SidebarRefreshQueue | null>(null);
  if (!refreshQueueRef.current) {
    refreshQueueRef.current = new SidebarRefreshQueue(
      () => workersRef.current.performLoadAll(),
      (scopes) => workersRef.current.performTargetedRefresh(scopes),
    );
  }
  const refreshQueue = refreshQueueRef.current;
  const loadAll = useCallback(() => refreshQueue.enqueueFull(), [refreshQueue]);

  useEffect(() => {
    loadAll().catch(() => {});
  }, [loadAll, refreshKey, projects, archivedIds]);

  // Reconcile the newly active project's entire subtree. The queue
  // serializes this with full and lifecycle refreshes.
  useEffect(() => {
    if (activeProjectId) refreshQueue.enqueueCatchUpProject(activeProjectId);
  }, [activeProjectId, refreshQueue]);

  // Last `pendingProjectRefreshes.counter` we already dispatched.
  // App.tsx bumps the counter on every event burst and never
  // clears the payload; without this, any callback-dep change
  // (notably `activeProjectId`/`activeWorktreeId` changes) re-fires
  // the same burst and
  // re-issues the last lifecycle's session/worktree requests —
  // which is exactly the request storm this whole change was
  // supposed to prevent.
  const lastConsumedRefreshesCounterRef = useRef<number>(-1);

  /**
   * Targeted refresh on lifecycle events. The old behavior re-ran
   * `loadAll` for *every* event, which under many worktrees saturated
   * the server with parallel `GET /sessions?worktreeId=…` requests
   * (each request walks a worktree's session directory and parses
   * every JSON file). With 15+ worktrees the N+1 walk dominated the
   * 50ms debounce window and the UI was stuck on `(pending)` rows.
   *
   * App.tsx accumulates every scope touched during the debounce
   * window into `pendingProjectRefreshes`, so this effect can fan
   * out into one targeted refresh per scope:
   *   - `sessions`  → re-fetch each affected worktree's sessions
   *   - `worktrees` → re-fetch each affected project's worktree list
   *   - `hasProjectEvent` → no-op here; App already refreshed the
   *                         projects list and `loadAll`'s `projects`
   *                         dep re-runs the full walk.
   *
   * Consume-once: ignore a payload whose `counter` matches the last
   * one we dispatched. New bursts get a fresh counter from App.tsx.
   */
  useEffect(() => {
    if (!pendingProjectRefreshes) return;
    if (pendingProjectRefreshes.counter === lastConsumedRefreshesCounterRef.current) {
      return;
    }
    lastConsumedRefreshesCounterRef.current = pendingProjectRefreshes.counter;
    pendingProjectRefreshes.sessions.forEach((scope) => {
      refreshQueue.enqueueSession(scope.projectId, scope.worktreeId);
    });
    pendingProjectRefreshes.worktrees.forEach((projectId) => {
      refreshQueue.enqueueProject(projectId);
    });
  }, [pendingProjectRefreshes, refreshQueue]);

  useEffect(() => {
    if (
      persistedAttentionReady &&
      activeSessionIds.size === 0 &&
      awaitingInputSessionIds.size === 0
    ) return;
    const interval = window.setInterval(() => {
      refreshActiveSessions().catch(() => {});
    }, 2000);
    return () => window.clearInterval(interval);
  }, [persistedAttentionReady, activeSessionIds, awaitingInputSessionIds, refreshActiveSessions]);

  const toggleWorktree = (projectId: string, worktreeId: string) => {
    setProjectData((prev) =>
      prev.map((p) =>
        p.id === projectId
          ? {
              ...p,
              worktrees: p.worktrees.map((w) =>
                w.id === worktreeId ? { ...w, isExpanded: !w.isExpanded } : w,
              ),
            }
          : p,
      ),
    );
  };

  const showMoreSessions = (projectId: string, worktreeId: string) => {
    const key = worktreeVisibilityKey(projectId, worktreeId);
    setVisibleSessionCounts((prev) => ({
      ...prev,
      [key]: (prev[key] ?? SESSION_BATCH_SIZE) + SESSION_BATCH_SIZE,
    }));
  };

  const confirmDeleteProject = async () => {
    if (!confirmDeleteProjectId) return;
    if (deletingProject) return;
    if (onBeforeRemove?.({ projectId: confirmDeleteProjectId }) === false) return;
    setDeletingProject(true);
    try {
      await deleteProject(confirmDeleteProjectId);
      setConfirmDeleteProjectId(null);
      onProjectsChanged();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to delete project",
      );
    } finally {
      setDeletingProject(false);
    }
  };

  const confirmDeleteWorktreeAction = async () => {
    if (!confirmDeleteWorktree) return;
    if (deletingWorktree) return;
    const { projectId, worktreeId, dirtyFiles } = confirmDeleteWorktree;
    if (onBeforeRemove?.({ projectId, worktreeId }) === false) return;
    // Issue #332: when the orchestrator already returned the dirty
    // file list for this worktree, the user has seen the warning and
    // clicked through to retry — pass `?force=1` so we don't loop on
    // the same 409. A first-time attempt (dirtyFiles === null) uses
    // the safe-by-default path so the user gets the chance to abort.
    const force = dirtyFiles !== null && confirmDeleteWorktree.origin !== "external";
    setDeletingWorktree(true);
    try {
      await deleteWorktree(projectId, worktreeId, { force });
      setConfirmDeleteWorktree(null);
      await loadAll();
      toast.success(confirmDeleteWorktree.origin === "external" ? "Stopped tracking worktree" : "Worktree deleted");
    } catch (err) {
      // The orchestrator's safe-by-default gate (issue #332) returns
      // 409 with `dirtyFiles` when the worktree has uncommitted
      // changes, and 409 with the same field when `?force=1` was sent
      // but no archive script is configured. Capture the file list
      // and keep the dialog open so the user can see what changed
      // and decide whether to retry with force (only when an archive
      // is configured).
      const dirty = (err as Error & { dirtyFiles?: unknown }).dirtyFiles;
      if (
        Array.isArray(dirty) &&
        dirty.length > 0 &&
        !force
      ) {
        setConfirmDeleteWorktree({
          projectId,
          worktreeId,
          name: confirmDeleteWorktree.name,
          origin: confirmDeleteWorktree.origin,
          dirtyFiles: dirty,
        });
        return;
      }
      toast.error(
        err instanceof Error ? err.message : "Failed to delete worktree",
      );
    } finally {
      setDeletingWorktree(false);
    }
  };

  const openRenameDialog = (
    projectId: string,
    worktreeId: string,
    session: SessionSummary,
  ) => {
    setRenameSession({ projectId, worktreeId, sessionId: session.id });
    setRenameDraft(session.title ?? "");
  };

  // Persist a renamed session title, updating local state optimistically so
  // the new title shows immediately without a full reload.
  const handleRename = async () => {
    if (!renameSession) return;
    const { projectId, worktreeId, sessionId } = renameSession;
    const next = renameDraft.trim();
    setSavingRename(true);
    try {
      const updated = await updateSessionTitle(
        projectId,
        sessionId,
        next,
        worktreeId,
      );
      setProjectData((prev) =>
        prev.map((p) =>
          p.id === projectId
            ? {
                ...p,
                worktrees: p.worktrees.map((w) =>
                  w.id === worktreeId
                    ? {
                        ...w,
                        sessions: w.sessions.map((s) =>
                          s.id === sessionId
                            ? { ...s, title: updated.title }
                            : s,
                        ),
                      }
                    : w,
                ),
              }
            : p,
        ),
      );
      setRenameSession(null);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to rename conversation",
      );
    } finally {
      setSavingRename(false);
    }
  };

  const openSetupLog = async (
    projectId: string,
    projectName: string,
    worktreeId: string,
    worktreeName: string,
  ) => {
    setSetupLog({
      projectId,
      projectName,
      worktreeId,
      worktreeName,
      loading: true,
      error: null,
      log: null,
      exitCode: null,
      ranAt: null,
      running: false,
      lines: [],
      streamError: null,
    });
    try {
      const data = await fetchWorktreeSetupLog(projectId, worktreeId);
      setSetupLog((prev) =>
        prev && prev.worktreeId === worktreeId
          ? {
              ...prev,
              loading: false,
              log: data.log,
              exitCode: data.exitCode,
              ranAt: data.ranAt,
              error: data.log
                ? null
                : "No setup log is available for this worktree yet.",
            }
          : prev,
      );
    } catch (err) {
      setSetupLog((prev) =>
        prev && prev.worktreeId === worktreeId
          ? {
              ...prev,
              loading: false,
              error:
                err instanceof Error
                  ? err.message
                  : "Failed to load setup log",
            }
          : prev,
      );
    }
  };

  const closeSetupLog = () => {
    setupRunCancelRef.current?.();
    setupRunCancelRef.current = null;
    setSetupLog(null);
  };

  const rerunSetup = async () => {
    if (!setupLog || setupLog.running) return;
    setSetupLog((prev) =>
      prev
        ? { ...prev, running: true, lines: [], streamError: null, error: null }
        : prev,
    );

    const { events, cancel, result } = runWorktreeSetup(
      setupLog.projectId,
      setupLog.worktreeId,
    );
    setupRunCancelRef.current = cancel;

    (async () => {
      try {
        for await (const event of events as AsyncIterable<WorktreeSetupEvent>) {
          if (event.type === "log") {
            const text = event.text.endsWith("\n")
              ? event.text.slice(0, -1)
              : event.text;
            setSetupLog((prev) =>
              prev && prev.worktreeId === setupLog.worktreeId
                ? { ...prev, lines: [...prev.lines, text] }
                : prev,
            );
          } else if (event.type === "error") {
            setSetupLog((prev) =>
              prev && prev.worktreeId === setupLog.worktreeId
                ? { ...prev, streamError: event.text }
                : prev,
            );
          }
        }
        const updated = await result;
        // Refresh the cached log so the dialog shows the freshly written
        // setup.log plus the new exit code/timestamp.
        const data = await fetchWorktreeSetupLog(
          setupLog.projectId,
          setupLog.worktreeId,
        );
        setSetupLog((prev) =>
          prev && prev.worktreeId === setupLog.worktreeId
            ? {
                ...prev,
                running: false,
                log: data.log,
                exitCode: data.exitCode ?? updated.setupExitCode ?? null,
                ranAt: data.ranAt ?? updated.setupRanAt ?? null,
                error: data.log
                  ? null
                  : "Setup finished without producing a log file.",
              }
            : prev,
        );
        // Mirror the new exit code into the sidebar's worktree list so the `!`
        // indicator clears as soon as a retry succeeds.
        setProjectData((prev) =>
          prev.map((p) =>
            p.id === setupLog.projectId
              ? {
                  ...p,
                  worktrees: p.worktrees.map((w) =>
                    w.id === updated.id
                      ? {
                          ...w,
                          setupExitCode: updated.setupExitCode,
                          setupRanAt: updated.setupRanAt,
                          setupLogPath: updated.setupLogPath,
                        }
                      : w,
                  ),
                }
              : p,
          ),
        );
        if (updated.setupExitCode === 0) {
          toast.success("Setup completed");
        } else if (updated.setupExitCode != null) {
          toast.error(`Setup exited with code ${updated.setupExitCode}`);
        }
      } catch (err) {
        setSetupLog((prev) =>
          prev && prev.worktreeId === setupLog.worktreeId
            ? {
                ...prev,
                running: false,
                streamError:
                  err instanceof Error
                    ? err.message
                    : "Failed to run setup script",
              }
            : prev,
        );
      } finally {
        setupRunCancelRef.current = null;
      }
    })();
  };

  // Make sure an in-flight run is cancelled if the component unmounts.
  useEffect(() => {
    return () => {
      setupRunCancelRef.current?.();
    };
  }, []);

  const formatTime = (iso: string) => {
    const diff = Date.now() - new Date(iso).getTime();
    const mins = Math.floor(diff / 60000);
    if (mins < 60) return `${mins}m`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h`;
    const days = Math.floor(hours / 24);
    return `${days}d`;
  };

  return (
    <aside className="flex h-full flex-col border-r border-border bg-sidebar" style={{ width: "100%" }}>
      <ScrollArea className="flex-1 overflow-hidden px-3">
        <TaskQueue
          tasks={tasks}
          activeSessionId={activeSessionId}
          boardOpen={boardOpen}
          onOpenBoard={onOpenBoard}
          onOpenTask={onOpenTask}
          onMarkDone={onMarkTaskDone}
          onOpenPullRequest={onOpenTaskPullRequest}
        />

        <Separator />

        <div className="flex items-center justify-between py-3">
          <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
            Projects
          </span>
          <button
            type="button"
            onClick={onNewProject}
            className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground"
            title="New project"
            aria-label="New project"
          >
            <FolderPlus className="h-3.5 w-3.5" />
            <span>New</span>
          </button>
        </div>

        <div className="flex flex-col gap-1 pb-3">
          {projectData.length === 0 ? (
            <span className="px-3 py-2 text-xs text-muted-foreground">
              No projects yet
            </span>
          ) : (
            projectData.map((project) => (
              <div key={project.id}>
                <div className="group flex items-center">
                  <button
                    onClick={() => {
                      onOpenCoordinator(project.id);
                    }}
                    className={cn(
                      "flex flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-colors min-w-0",
                      project.id === activeProjectId
                        ? "text-sidebar-foreground"
                        : "text-sidebar-foreground/80 hover:bg-sidebar-accent",
                    )}
                  >
                    <FolderOpen className="h-4 w-4 shrink-0 text-muted-foreground" />
                    <span className="truncate">{project.name}</span>
                  </button>
                  <button type="button" title="Worktrees and conversations" aria-label={`Manage ${project.name} worktrees and conversations`} className="rounded p-1 text-muted-foreground hover:text-sidebar-foreground" onClick={() => setManagedProjectId(project.id)}><GitBranch className="h-3.5 w-3.5" /></button>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      onEditProject(project.id);
                    }}
                    title="Edit project"
                    className="opacity-100 md:opacity-0 md:group-hover:opacity-100 rounded p-1 text-muted-foreground hover:text-sidebar-foreground transition-all"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      setConfirmDeleteProjectId(project.id);
                    }}
                    title="Delete project"
                    className="opacity-100 md:opacity-0 md:group-hover:opacity-100 rounded p-1 text-muted-foreground hover:text-destructive transition-all"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>

                <Dialog open={managedProjectId === project.id} onOpenChange={(open) => { if (!open) setManagedProjectId(null); }}>
                  <DialogContent className="max-h-[85vh] overflow-auto">
                  <DialogTitle>{project.name}: worktrees and conversations</DialogTitle>
                  <DialogDescription>Open conversations and manage this project's worktrees.</DialogDescription>
                  <div className="ml-4 flex flex-col">
                    <CoordinatorEntry
                      active={Boolean(
                        project.coordinatorSessionId &&
                          project.coordinatorSessionId === activeSessionId,
                      )}
                      running={Boolean(
                        project.coordinatorSessionId &&
                          activeSessionIds.has(project.coordinatorSessionId),
                      )}
                      needsAttention={Boolean(
                        project.coordinatorSessionId &&
                          awaitingInputSessionIds.has(project.coordinatorSessionId),
                      )}
                      onOpen={() => onOpenCoordinator(project.id)}
                    />
                    {project.worktrees.length === 0 ? (
                      <span className="px-4 py-1.5 text-xs text-muted-foreground">
                        No worktrees
                      </span>
                    ) : (
                      project.worktrees.map((listedWorktree) => {
                        // The coordinator is pinned above the tree, so
                        // the main worktree does not list it again.
                        const worktree = listedWorktree.isMain && project.coordinatorSessionId
                          ? {
                              ...listedWorktree,
                              sessions: listedWorktree.sessions.filter(
                                (session) => session.id !== project.coordinatorSessionId,
                              ),
                            }
                          : listedWorktree;
                        const storedVisibleSessionCount =
                          visibleSessionCounts[
                            worktreeVisibilityKey(project.id, worktree.id)
                          ] ?? SESSION_BATCH_SIZE;
                        const activeSessionIndex = worktree.sessions.findIndex(
                          (session) => session.id === activeSessionId,
                        );
                        const visibleSessionCount =
                          activeSessionIndex >= 0
                            ? Math.max(
                                storedVisibleSessionCount,
                                activeSessionIndex + 1,
                              )
                            : storedVisibleSessionCount;
                        const visibleSessions = worktree.sessions.slice(
                          0,
                          visibleSessionCount,
                        );
                        const remainingSessionCount =
                          worktree.sessions.length - visibleSessions.length;

                        return (
                          <div key={worktree.id}>
                            <div className="group/worktree flex items-center">
                              <div className="relative flex min-w-0 flex-1 items-center">
                              <button
                                onClick={() =>
                                  toggleWorktree(project.id, worktree.id)
                                }
                                className={cn(
                                  "flex flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-colors min-w-0",
                                  worktree.id === activeWorktreeId
                                    ? "text-sidebar-foreground"
                                    : "text-sidebar-foreground/80 group-hover/worktree:bg-sidebar-accent",
                                )}
                              >
                                {worktree.isExpanded ? (
                                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                                ) : (
                                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                                )}
                                <WorktreeStateIcon worktree={worktree} />
                                <span
                                  className={cn(
                                    "truncate",
                                    worktree.presence === "removed" && "text-muted-foreground",
                                  )}
                                >
                                  {worktree.name}
                                  <ServerIndicator projectId={project.id} worktreeId={worktree.id} />
                                  {worktree.setupExitCode != null &&
                                    worktree.setupExitCode !== 0 && (
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          void openSetupLog(
                                            project.id,
                                            project.name,
                                            worktree.id,
                                            worktree.name,
                                          );
                                        }}
                                        className="ml-1 inline-flex h-4 w-4 items-center justify-center rounded-full bg-destructive/15 align-middle text-destructive transition-colors hover:bg-destructive/25 focus:outline-none focus:ring-1 focus:ring-destructive"
                                        title="Setup failed — click to view log"
                                        aria-label={`View setup log for ${worktree.name}`}
                                      >
                                        <AlertTriangle className="h-3 w-3" />
                                      </button>
                                    )}
                                </span>
                              </button>
                              {/* Desktop: hover actions overlay the end of the title
                                  instead of reserving width. Mobile: inline. */}
                              <div
                                className={cn(
                                  "flex shrink-0 items-center md:pointer-events-none md:absolute md:inset-y-0 md:right-0 md:rounded-r-md md:pl-1 md:opacity-0 md:transition-opacity md:group-hover/worktree:pointer-events-auto md:group-hover/worktree:opacity-100",
                                  "md:before:pointer-events-none md:before:absolute md:before:inset-y-0 md:before:right-full md:before:w-4 md:before:bg-linear-to-l md:before:to-transparent",
                                  worktree.id === activeWorktreeId
                                    ? "md:bg-sidebar md:before:from-sidebar"
                                    : "md:bg-sidebar-accent md:before:from-sidebar-accent",
                                )}
                              >
                              <ServerToggleButton projectId={project.id} worktree={worktree} />
                              {/* Feature-worktree conversations belong to tasks: they start from
                                  `tasks create` or "New session on this task", so the task is
                                  known before the agent runs. Only main offers a free conversation. */}
                              {worktree.isMain && (
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onNewThread(project.id, worktree.id);
                                  }}
                                  disabled={worktree.presence === "missing" || worktree.presence === "removed"}
                                  title={`New conversation in ${worktree.name}`}
                                  aria-label={`New conversation in ${worktree.name}`}
                                  className="rounded p-1 text-muted-foreground hover:text-sidebar-foreground transition-all"
                                >
                                  <PenSquare className="h-3.5 w-3.5" />
                                </button>
                              )}
                              {!worktree.isMain && worktree.presence !== "removed" && (
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setConfirmDeleteWorktree({
                                      projectId: project.id,
                                      worktreeId: worktree.id,
                                      name: worktree.name,
                                      origin: worktree.origin,
                                      dirtyFiles: null,
                                    });
                                  }}
                                  title={worktree.origin === "external" ? "Stop tracking worktree" : "Delete worktree"}
                                  className={cn(
                                    "rounded p-1 text-muted-foreground transition-all",
                                    worktree.origin === "external" ? "hover:text-sidebar-foreground" : "hover:text-destructive",
                                  )}
                                >
                                  {worktree.origin === "external"
                                    ? <Archive className="h-3.5 w-3.5" />
                                    : <Trash2 className="h-3.5 w-3.5" />}
                                </button>
                              )}
                              </div>
                              </div>
                              {worktree.linkedPr && (
                                <PullRequestBadge
                                  number={worktree.linkedPr.number}
                                  state={worktree.linkedPr.state}
                                  onClick={() =>
                                    onOpenPullRequest(
                                      project.id,
                                      worktree.id,
                                      worktree.sessions[0]?.id,
                                    )
                                  }
                                  className="ml-1"
                                />
                              )}
                            </div>

                            {worktree.isExpanded && (
                              <div className="ml-4 flex flex-col">
                                {worktree.sessions.length === 0 ? (
                                  <span className="px-4 py-1.5 text-xs text-muted-foreground">
                                    No sessions
                                  </span>
                                ) : (
                                  <>
                                    {/* Issue #351: parent / child
                                        subtree. Group the visible
                                        sessions by `parentId` so a
                                        parent can render its children
                                        inline below, indented one
                                        level. Parents whose children
                                        include at least one `active`
                                        child are auto-expanded on
                                        first render; the user can
                                        collapse / re-expand via a
                                        chevron on the parent row.
                                        Cross-worktree children (a
                                        parent on the main worktree
                                        with a child on a feature
                                        worktree) are NOT rendered
                                        here — `visibleSessions` is
                                        already worktree-scoped, and
                                        issue #351's "Decisions"
                                        section explicitly excludes
                                        cross-worktree recursion in
                                        v1. */}
                                    {(() => {
                                      const parentGroups =
                                        groupSessionsByParent(
                                          visibleSessions,
                                        );
                                      const expandedSet =
                                        expandedSubtreeIds;
                                      return parentGroups.roots.map(
                                        (session) => {
                                          const children =
                                            parentGroups.childrenByParent.get(
                                              session.id,
                                            );
                                          const hasChildren =
                                            !!children &&
                                            children.length > 0;
                                          // Auto-expand on first
                                          // render when the helper
                                          // says so. The check uses
                                          // `expandedSet.has(...)` as
                                          // a proxy for "the user has
                                          // explicitly toggled this
                                          // parent" so an explicit
                                          // collapse sticks.
                                          const isExpanded =
                                            hasChildren &&
                                            (expandedSet.has(session.id) ||
                                              (isSubtreeExpandedByDefault(
                                                children ?? [],
                                              ) &&
                                                !expandedSet.has(
                                                  `__collapsed__${session.id}`,
                                                )));
                                          return (
                                            <div
                                              key={session.id}
                                              className="flex flex-col"
                                            >
                                              <div className="group/session flex items-center">
                                                <button
                                                  onClick={() =>
                                                    onSelectSession(
                                                      project.id,
                                                      session.id,
                                                      worktree.id,
                                                    )
                                                  }
                                                  className={cn(
                                                    "flex flex-1 items-center justify-between gap-3 rounded-md px-4 py-1.5 text-sm transition-colors min-w-0",
                                                    session.id ===
                                                      activeSessionId
                                                      ? "bg-sidebar-accent text-sidebar-foreground"
                                                      : "text-sidebar-foreground/80 hover:bg-sidebar-accent",
                                                  )}
                                                >
                                                  <span className="flex min-w-0 flex-1 items-center gap-2 truncate pr-2">
                                                    {hasChildren ? (
                                                      <button
                                                        type="button"
                                                        onClick={(e) => {
                                                          e.stopPropagation();
                                                          toggleSubtree(
                                                            session.id,
                                                            isExpanded,
                                                          );
                                                        }}
                                                        aria-label={
                                                          isExpanded
                                                            ? "Collapse children"
                                                            : "Expand children"
                                                        }
                                                        aria-expanded={
                                                          isExpanded
                                                        }
                                                        className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-sidebar-foreground"
                                                      >
                                                        {isExpanded ? (
                                                          <ChevronDown className="h-3 w-3" />
                                                        ) : (
                                                          <ChevronRight className="h-3 w-3" />
                                                        )}
                                                      </button>
                                                    ) : null}
                                                    <SessionProviderIcon
                                                      provider={
                                                        session.provider
                                                      }
                                                      className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                                                    />
                                                    {awaitingInputSessionIds.has(
                                                      session.id,
                                                    ) ? (
                                                      <span
                                                        className="h-2 w-2 shrink-0 rounded-full bg-amber-400"
                                                        title="Awaiting your input"
                                                        aria-label="Awaiting your input"
                                                      />
                                                    ) : null}
                                                    <span className="truncate">
                                                      {session.title ||
                                                        session.id.slice(0, 8)}
                                                    </span>
                                                    {hasChildren ? (
                                                      <span
                                                        className="ml-1 shrink-0 rounded-full bg-sidebar-accent px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
                                                        title={`${children.length} child session${children.length === 1 ? "" : "s"}`}
                                                      >
                                                        {children.length}
                                                      </span>
                                                    ) : null}
                                                  </span>
                                                  {activeSessionIds.has(
                                                    session.id,
                                                  ) ? (
                                                    <Loader2 className="hidden h-3 w-3 shrink-0 animate-spin text-muted-foreground md:inline md:group-hover/session:hidden" />
                                                  ) : (
                                                    <span className="hidden shrink-0 text-xs text-muted-foreground md:inline md:group-hover/session:hidden">
                                                      {formatTime(
                                                        session.lastActiveAt,
                                                      )}
                                                    </span>
                                                  )}
                                                  <span
                                                    role="button"
                                                    tabIndex={0}
                                                    onClick={(e) => {
                                                      e.stopPropagation();
                                                      openRenameDialog(
                                                        project.id,
                                                        worktree.id,
                                                        session,
                                                      );
                                                    }}
                                                    className="inline-flex shrink-0 rounded p-0.5 text-muted-foreground hover:text-sidebar-foreground transition-colors md:hidden md:group-hover/session:inline-flex"
                                                    title="Rename conversation"
                                                  >
                                                    <Pencil className="h-3.5 w-3.5" />
                                                  </span>
                                                  <span
                                                    role="button"
                                                    tabIndex={0}
                                                    onClick={(e) => {
                                                      e.stopPropagation();
                                                      void requestArchive(
                                                        project.id,
                                                        session.id,
                                                        worktree.id,
                                                      );
                                                    }}
                                                    onMouseEnter={() => {
                                                      void loadArchiveBlockers(
                                                        project.id,
                                                        session.id,
                                                        worktree.id,
                                                      );
                                                    }}
                                                    aria-disabled={
                                                      checkingArchiveIds.has(
                                                        session.id,
                                                      ) ||
                                                      (archiveBlockersBySession[
                                                        session.id
                                                      ]?.length ?? 0) > 0
                                                    }
                                                    className={cn(
                                                      "inline-flex shrink-0 rounded p-0.5 text-muted-foreground hover:text-sidebar-foreground transition-colors md:hidden md:group-hover/session:inline-flex",
                                                      (checkingArchiveIds.has(
                                                        session.id,
                                                      ) ||
                                                        (archiveBlockersBySession[
                                                          session.id
                                                        ]?.length ?? 0) > 0) &&
                                                        "cursor-not-allowed opacity-50",
                                                    )}
                                                    title={
                                                      checkingArchiveIds.has(
                                                        session.id,
                                                      )
                                                        ? "Checking archive status…"
                                                        : archiveBlockersBySession[
                                                              session.id
                                                            ]?.length
                                                          ? `Cannot archive: ${describeArchiveBlockers(archiveBlockersBySession[session.id])}`
                                                          : "Archive session"
                                                    }
                                                  >
                                                    <Archive className="h-3.5 w-3.5" />
                                                  </span>
                                                </button>
                                              </div>
                                              {hasChildren && isExpanded ? (
                                                <div
                                                  className="ml-6 flex flex-col border-l border-sidebar-border pl-2"
                                                  data-testid={`subtree-${session.id}`}
                                                >
                                                  {children.map((child) => (
                                                    <div
                                                      key={child.id}
                                                      className="group/child flex items-center"
                                                    >
                                                      <button
                                                        onClick={() =>
                                                          onSelectSession(
                                                            project.id,
                                                            child.id,
                                                            worktree.id,
                                                          )
                                                        }
                                                        className={cn(
                                                          "flex flex-1 items-center justify-between gap-3 rounded-md px-3 py-1.5 text-sm transition-colors min-w-0",
                                                          child.id ===
                                                            activeSessionId
                                                            ? "bg-sidebar-accent text-sidebar-foreground"
                                                            : "text-sidebar-foreground/80 hover:bg-sidebar-accent",
                                                        )}
                                                      >
                                                        <span className="flex min-w-0 flex-1 items-center gap-2 truncate pr-2">
                                                          <SessionProviderIcon
                                                            provider={
                                                              child.provider
                                                            }
                                                            className="h-3 w-3 shrink-0 text-muted-foreground"
                                                          />
                                                          {awaitingInputSessionIds.has(
                                                            child.id,
                                                          ) ? (
                                                            <span
                                                              className="h-2 w-2 shrink-0 rounded-full bg-amber-400"
                                                              title="Awaiting your input"
                                                              aria-label="Awaiting your input"
                                                            />
                                                          ) : null}
                                                          <span className="truncate text-xs">
                                                            {child.title ||
                                                              child.id.slice(
                                                                0,
                                                                8,
                                                              )}
                                                          </span>
                                                        </span>
                                                        {activeSessionIds.has(
                                                          child.id,
                                                        ) ? (
                                                          <Loader2 className="h-3 w-3 shrink-0 animate-spin text-muted-foreground" />
                                                        ) : (
                                                          <span className="text-xs text-muted-foreground">
                                                            {formatTime(
                                                              child.lastActiveAt,
                                                            )}
                                                          </span>
                                                        )}
                                                        <span
                                                          role="button"
                                                          tabIndex={0}
                                                          onClick={(e) => {
                                                            e.stopPropagation();
                                                            void requestArchive(
                                                              project.id,
                                                              child.id,
                                                              worktree.id,
                                                            );
                                                          }}
                                                          onMouseEnter={() => {
                                                            void loadArchiveBlockers(
                                                              project.id,
                                                              child.id,
                                                              worktree.id,
                                                            );
                                                          }}
                                                          aria-disabled={
                                                            checkingArchiveIds.has(
                                                              child.id,
                                                            ) ||
                                                            (archiveBlockersBySession[
                                                              child.id
                                                            ]?.length ?? 0) >
                                                              0
                                                          }
                                                          className={cn(
                                                            "inline-flex shrink-0 rounded p-0.5 text-muted-foreground hover:text-sidebar-foreground transition-colors md:hidden md:group-hover/child:inline-flex",
                                                            (checkingArchiveIds.has(
                                                              child.id,
                                                            ) ||
                                                              (archiveBlockersBySession[
                                                                child.id
                                                              ]?.length ?? 0) >
                                                                0) &&
                                                              "cursor-not-allowed opacity-50",
                                                          )}
                                                          title={
                                                            checkingArchiveIds.has(
                                                              child.id,
                                                            )
                                                              ? "Checking archive status…"
                                                              : archiveBlockersBySession[
                                                                    child.id
                                                                  ]?.length
                                                                ? `Cannot archive: ${describeArchiveBlockers(archiveBlockersBySession[child.id])}`
                                                                : "Archive session"
                                                          }
                                                        >
                                                          <Archive className="h-3 w-3" />
                                                        </span>
                                                      </button>
                                                    </div>
                                                  ))}
                                                </div>
                                              ) : null}
                                            </div>
                                          );
                                        },
                                      );
                                    })()}
                                    {remainingSessionCount > 0 && (
                                      <button
                                        type="button"
                                        onClick={() =>
                                          showMoreSessions(
                                            project.id,
                                            worktree.id,
                                          )
                                        }
                                        className="mx-2 mt-1 rounded-md px-2 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground"
                                      >
                                        Show more
                                      </button>
                                    )}
                                  </>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })
                    )}
                    {/* Dedicated archive view lives outside the
                        sidebar; the inline "Show archived" link
                        below each project gives the user a
                        discoverable route to it without making the
                        user scroll the project list. The handler
                        is wired in App; on mobile it also closes
                        the sidebar so the archive view takes the
                        main area. Always shown — even when the
                        live worktree list is empty, every project
                        is a candidate for archived worktrees, and
                        a project with *only* archived worktrees is
                        a real state that needs a discoverable
                        route back. */}
                    <button
                      type="button"
                      data-testid={`show-archived-${project.id}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onShowArchived(project.id);
                      }}
                      className="mx-2 mt-1 flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground"
                    >
                      <Archive className="h-3.5 w-3.5" aria-hidden="true" />
                      Show archived
                    </button>
                  </div>
                  </DialogContent>
                </Dialog>
              </div>
            ))
          )}
        </div>
      </ScrollArea>

      <Separator />
      <SidebarBottomBar onSettings={onSettings} />

      <Dialog
        open={!!confirmDeleteProjectId}
        onOpenChange={(open) => {
          if (!open && !deletingProject) setConfirmDeleteProjectId(null);
        }}
      >
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>Delete project</DialogTitle>
            <DialogDescription>
              Are you sure you want to delete{" "}
              <span className="font-medium text-foreground">
                {projectData.find((p) => p.id === confirmDeleteProjectId)?.name}
              </span>
              ? This action cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose
              render={<Button variant="outline" disabled={deletingProject} />}
            >
              Cancel
            </DialogClose>
            <DestructiveConfirmButton
              loading={deletingProject}
              onClick={confirmDeleteProject}
            />
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!confirmDeleteWorktree}
        onOpenChange={(open) => {
          if (!open && !deletingWorktree) setConfirmDeleteWorktree(null);
        }}
      >
        <DialogContent showCloseButton={false} className="max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {confirmDeleteWorktree?.origin === "external"
                ? "Stop tracking worktree"
                : confirmDeleteWorktree?.dirtyFiles
                ? "Force delete worktree"
                : "Delete worktree"}
            </DialogTitle>
            <DialogDescription>
              {confirmDeleteWorktree?.origin === "external" ? (
                <>
                  Stop tracking <span className="break-all font-medium text-foreground">{confirmDeleteWorktree.name}</span>?
                  Its directory and Git worktree stay intact. Existing conversations remain as history.
                </>
              ) : confirmDeleteWorktree?.dirtyFiles ? (
                <>
                  Worktree{" "}
                  <span className="break-all font-medium text-foreground">
                    {confirmDeleteWorktree.name}
                  </span>{" "}
                  has uncommitted changes. Force-deleting will discard
                  them permanently (the orchestrator runs the
                  project&apos;s <code>archive.sh</code> first, when
                  one is configured, and refuses otherwise).
                </>
              ) : (
                <>
                  Delete worktree{" "}
                  <span className="break-all font-medium text-foreground">
                    {confirmDeleteWorktree?.name}
                  </span>
                  ? This removes the directory from disk. The git
                  branch is kept.
                </>
              )}
            </DialogDescription>
          </DialogHeader>
          {confirmDeleteWorktree?.dirtyFiles && (
            <div className="min-w-0 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs">
              <p className="mb-1 font-medium text-destructive">
                Uncommitted changes:
              </p>
              <ul className="list-disc space-y-0.5 break-all pl-5 font-mono text-foreground/80">
                {confirmDeleteWorktree.dirtyFiles
                  .slice(0, 10)
                  .map((file) => (
                    <li key={file}>{file}</li>
                  ))}
                {confirmDeleteWorktree.dirtyFiles.length > 10 && (
                  <li>
                    … and {confirmDeleteWorktree.dirtyFiles.length - 10}{" "}
                    more
                  </li>
                )}
              </ul>
            </div>
          )}
          <DialogFooter>
            <DialogClose
              render={<Button variant="outline" disabled={deletingWorktree} />}
            >
              Cancel
            </DialogClose>
            <DestructiveConfirmButton
              loading={deletingWorktree}
              onClick={confirmDeleteWorktreeAction}
              label={
                confirmDeleteWorktree?.origin === "external"
                  ? "Stop tracking"
                  : confirmDeleteWorktree?.dirtyFiles ? "Force delete" : undefined
              }
            />
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!renameSession}
        onOpenChange={(open) => {
          if (!open && !savingRename) setRenameSession(null);
        }}
      >
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>Rename conversation</DialogTitle>
            <DialogDescription>
              Give this conversation a title to help you find it later.
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleRename();
            }}
          >
            <input
              autoFocus
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              placeholder="Untitled conversation"
              className="w-full rounded-md border border-border bg-transparent px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring"
            />
            <DialogFooter className="mt-4">
              <DialogClose render={<Button type="button" variant="outline" />}>
                Cancel
              </DialogClose>
              <Button type="submit" disabled={savingRename}>
                {savingRename ? "Saving…" : "Save"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!setupLog}
        onOpenChange={(open) => {
          if (!open) closeSetupLog();
        }}
      >
        <DialogContent
          showCloseButton={!setupLog?.running}
          className="sm:max-w-2xl"
        >
          {setupLog && (
            <>
              <DialogHeader>
                <DialogTitle className="flex items-center gap-2">
                  <AlertTriangle className="h-4 w-4 text-destructive" />
                  Setup failed
                </DialogTitle>
                <DialogDescription>
                  {setupLog.projectName} /{" "}
                  <span className="font-medium text-foreground">
                    {setupLog.worktreeName}
                  </span>
                </DialogDescription>
              </DialogHeader>

              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                <span>
                  Exit code:{" "}
                  <span className="font-mono text-foreground">
                    {setupLog.exitCode == null ? "—" : setupLog.exitCode}
                  </span>
                </span>
                <span>
                  Last run:{" "}
                  <span className="font-mono text-foreground">
                    {setupLog.ranAt
                      ? new Date(setupLog.ranAt).toLocaleString()
                      : "—"}
                  </span>
                </span>
              </div>

              <div className="rounded-md border border-border bg-zinc-950">
                <ScrollArea className="h-72 w-full">
                  <pre className="m-0 whitespace-pre-wrap break-words p-3 font-mono text-xs leading-relaxed text-zinc-100">
                    {setupLog.loading
                      ? "Loading setup log…"
                      : setupLog.running
                        ? setupLog.lines.join("\n") +
                          (setupLog.lines.length === 0
                            ? "Waiting for output…"
                            : "")
                        : setupLog.log ?? "(no log content)"}
                  </pre>
                </ScrollArea>
              </div>

              {(setupLog.error || setupLog.streamError) && (
                <p className="text-xs text-destructive">
                  {setupLog.error ?? setupLog.streamError}
                </p>
              )}

              <DialogFooter>
                <DialogClose
                  render={
                    <Button
                      type="button"
                      variant="outline"
                      disabled={setupLog.running}
                    />
                  }
                >
                  Close
                </DialogClose>
                <Button
                  type="button"
                  onClick={() => void rerunSetup()}
                  disabled={setupLog.running}
                >
                  {setupLog.running ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      Running…
                    </>
                  ) : (
                    <>
                      <RotateCw className="h-3.5 w-3.5" />
                      Re-run setup
                    </>
                  )}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={!!confirmArchiveSession}
        onOpenChange={(open) => {
          if (!open) setConfirmArchiveSession(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Archive this session?</AlertDialogTitle>
            <AlertDialogDescription>
              You can find it later in the archived sessions view.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={archivingSession}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={archivingSession}
              onClick={async (event) => {
                event.preventDefault();
                if (!confirmArchiveSession) return;
                const { projectId, sessionId, worktreeId } = confirmArchiveSession;
                setArchivingSession(true);
                try {
                  await archiveSession(projectId, sessionId, worktreeId);
                  setArchivedIds((prev) => new Set(prev).add(sessionId));
                  setProjectData((prev) =>
                    prev.map((p) =>
                      p.id === projectId
                        ? {
                            ...p,
                            worktrees: p.worktrees.map((w) =>
                              w.id === worktreeId
                                ? {
                                    ...w,
                                    sessions: w.sessions.filter(
                                      (s) => s.id !== sessionId,
                                    ),
                                  }
                                : w,
                            ),
                          }
                        : p,
                    ),
                  );
                  setConfirmArchiveSession(null);
                  toast.success("Session archived");
                } catch (error) {
                  // The server re-checks blockers atomically at archive time;
                  // a monitor or queued message can appear after preflight.
                  // Keep the row/dialog intact and surface that rejection.
                  toast.error(
                    error instanceof Error
                      ? error.message
                      : "Failed to archive session",
                  );
                  await loadArchiveBlockers(projectId, sessionId, worktreeId);
                } finally {
                  setArchivingSession(false);
                }
              }}
            >
              {archivingSession ? "Archiving…" : "Archive"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </aside>
  );
}

/* Leading icon for a worktree row: the branch icon, or an archive icon once removed. */
function WorktreeStateIcon({ worktree }: { worktree: Worktree }) {
  const className = "h-3.5 w-3.5 shrink-0 text-muted-foreground";
  if (worktree.presence === "removed") {
    return <Archive className={className} aria-label="Removed"><title>Removed</title></Archive>;
  }
  return <GitBranch className={className} />;
}

/*
 * Start or stop the worktree's run.sh server: play when stopped, pause when
 * running. Hidden without a run.sh, or for missing and removed worktrees.
 * The server announces the new state, which refreshes this row.
 */
function ServerToggleButton({ projectId, worktree }: { projectId: string; worktree: Worktree }) {
  const [pending, setPending] = useState(false);
  if (!worktree.hasRunScript) return null;
  if (worktree.presence === "missing" || worktree.presence === "removed") return null;
  const running = worktree.serverRunning === true;
  const label = running ? "Stop server" : "Start server";
  const toggle = async () => {
    setPending(true);
    try {
      if (running) await stopProjectScript(projectId, worktree.id);
      else await runProjectScript(projectId, worktree.id);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : `Failed to ${label.toLowerCase()}`);
    } finally {
      setPending(false);
    }
  };
  const Icon = pending ? Loader2 : running ? Pause : Play;
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        void toggle();
      }}
      disabled={pending}
      title={label}
      aria-label={`${label} for ${worktree.name}`}
      className={cn(
        "rounded p-1 transition-colors hover:text-sidebar-foreground disabled:cursor-wait",
        running ? "text-emerald-500" : "text-muted-foreground",
      )}
    >
      <Icon className={cn("h-3.5 w-3.5", pending && "animate-spin")} />
    </button>
  );
}
