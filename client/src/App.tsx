import { TaskQueue } from "./components/task-queue";
import { formatChord, isMacPlatform } from "./lib/shortcut-match.ts";
import { Component, useState, useEffect, useCallback, useRef, type ReactNode } from "react";
import { ArrowRight, Menu, PanelRight, X } from "lucide-react";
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
import { toast } from "sonner";
import {
  archiveSession,
  createTaskSession,
  deleteWorktree,
  ensureCoordinator,
  fetchProjects,
  fetchWorktreeRemovalOffer,
  markTaskDone,
  markTaskSeen,
  reopenTask,
  subscribeProjectEvents,
  type Project,
  type ProjectEvent,
  type TaskView,
} from "./api.ts";
import type { ControllerLinkTarget } from "../../shared/conversation-links.ts";
import { Sidebar } from "./components/sidebar.tsx";
import { TaskBoard } from "./components/TaskBoard.tsx";
import { CommandPalette } from "./components/CommandPalette.tsx";
import { useNavigationShortcuts } from "./lib/useNavigationShortcuts.ts";
import { StatusBar } from "./components/StatusBar.tsx";
import { ProjectSetup } from "./pages/ProjectSetup.tsx";
import { EditProject } from "./pages/EditProject.tsx";
import { SessionView } from "./pages/SessionView.tsx";
import { SettingsPage, type SettingsSection } from "./pages/Settings.tsx";
import { ArchivedWorktrees } from "./pages/ArchivedWorktrees.tsx";
import { useResizablePanel } from "./lib/useResizablePanel.ts";
import { useFocusShortcuts } from "./lib/useFocusShortcuts.ts";
import { bumpRelationshipsRefresh } from "./lib/session-relationships.ts";
import {
  ShortcutBindingsProvider,
  useShortcutBindingsContext,
} from "./lib/useShortcutBindings.tsx";
import { FileIndexProvider } from "./lib/useFileIndex.tsx";
import { TasksProvider, useTaskForSession, useTasks } from "./lib/useTasks.tsx";
import { pickNextTask } from "../../shared/tasks.ts";
import {
  confirmNewEditsAfterAwait,
  editorWillUnmount,
  focusDestinationNeedsConfirmation,
} from "./lib/dirty-navigation.ts";

/**
 * Time the conversation panel shows its auto-advance countdown before
 * navigating. The countdown is what keeps the user
 * from losing sight of the message they just sent: the in-flight
 * bubble stays on screen for at least this long, and they can
 * cancel the advance with the **Stay** button or Esc.
 *
 * Single source of truth — do not introduce a second timing knob.
 */
const FOCUS_ADVANCE_COUNTDOWN_MS = 4000;

export interface PendingFocusAdvance {
  sentFromSessionId: string;
  /** Epoch ms when the advance was scheduled. */
  scheduledAt: number;
}

export type View =
  | { page: "empty" }
  | { page: "new-project" }
  | { page: "edit-project"; projectId: string }
  | { page: "session"; projectId: string; worktreeId?: string; sessionId?: string }
  | { page: "archived-worktrees"; projectId: string }
  | { page: "board" }
  | { page: "settings"; section: SettingsSection };

class AppErrorBoundary extends Component<
  { children: ReactNode; resetKey: string },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidUpdate(prevProps: { resetKey: string }) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="flex flex-1 items-center justify-center p-4">
        <div className="max-w-md rounded-lg border border-destructive/40 bg-destructive/10 p-4">
          <div className="text-sm font-medium text-destructive-foreground">
            This view crashed while rendering.
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            {this.state.error.message}
          </p>
          <button
            type="button"
            onClick={() => this.setState({ error: null })}
            className="mt-4 rounded-md bg-accent px-3 py-1.5 text-xs text-accent-foreground"
          >
            Try again
          </button>
        </div>
      </div>
    );
  }
}

function loadSavedView(): View {
  try {
    const saved = localStorage.getItem("activeView");
    if (saved) return JSON.parse(saved) as View;
  } catch {}
  return { page: "empty" };
}

export function App() {
  return (
    <ShortcutBindingsProvider>
      <FileIndexProvider>
        <TasksProvider>
          <AppBody />
        </TasksProvider>
      </FileIndexProvider>
    </ShortcutBindingsProvider>
  );
}

function AppBody() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [view, setViewState] = useState<View>(loadSavedView);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(() => {
    const saved = loadSavedView();
    // The session and archive views are both project-scoped, so
    // the sidebar's project-events SSE stream needs the active
    // project id to be set on cold start. Other views (settings,
    // empty) deliberately start with no active project.
    if (saved.page === "session" || saved.page === "archived-worktrees") {
      return saved.projectId;
    }
    return null;
  });
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sessionSidebarOpen, setSessionSidebarOpen] = useState(false);
  const sessionSidebarTriggerRef = useRef<HTMLButtonElement>(null);
  const [mobileSessionHeading, setMobileSessionHeading] = useState<{ sessionId: string; title: string; context: string } | null>(null);
  const [prPanelRequest, setPrPanelRequest] = useState<{ worktreeId: string; id: number } | null>(null);
  const [sidebarRefreshKey, setSidebarRefreshKey] = useState(0);
  const tasksStore = useTasks();
  const tasksRef = useRef<TaskView[]>(tasksStore.tasks);
  tasksRef.current = tasksStore.tasks;
  // Offer shown after a task moves to Done (design §3).
  const [worktreeRemoval, setWorktreeRemoval] = useState<TaskView | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  // Lets memoized handlers (Next) reach the latest `completeTask`.
  const completeTaskRef = useRef<(task: TaskView) => Promise<TaskView | null>>(async () => null);
  // Post-reply auto-advance countdown: on by default. When off,
  // replies stay on the current session until the user hits Next,
  // Mark Done, or re-enables the toggle. The Next chord always
  // advances regardless of this setting (it's the manual escape
  // hatch). Persisted to localStorage so a user who turns it off
  // doesn't have to turn it off again on every reload.
  const [autoAdvance, setAutoAdvance] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem(
        "controller.focus.autoAdvance",
      );
      if (saved === "false") return false;
    } catch {
      // localStorage can throw in private-mode browsers; fall
      // through to the default.
    }
    return true;
  });
  // Live shortcut bindings shared with the Settings panel and the
  // Focus-queue keyboard listener. Read here (top of AppBody) so
  // both the conversation panel and `useFocusShortcuts` can use the
  // same configured chords.
  const shortcutBindings = useShortcutBindingsContext();
  // Scheduled "advance to the next focus item" while a 4-second
  // countdown is showing in the conversation panel. Set by
  // `handleFocusAdvanceAfterSend` after a send, cleared either by the
  // timer firing (then we navigate) or by any of the cancel paths
  // (S, Esc, manual nav, unmount). See issue #104.
  const [pendingFocusAdvance, setPendingFocusAdvance] =
    useState<PendingFocusAdvance | null>(null);
  const [archiveConfirmOpen, setArchiveConfirmOpen] = useState(false);
  // Live diff totals mirrored up from SessionView so the mobile top
  // header can show the same `+X -Y` chip the desktop header renders.
  // Null while no session is open or no files have changed.
  const [mobileDiffSummary, setMobileDiffSummary] = useState<
    { added: number; deleted: number } | null
  >(null);
  const pendingFocusAdvanceRef = useRef<PendingFocusAdvance | null>(null);
  const advanceTimerRef = useRef<number | null>(null);
  // The view to return to when settings is closed (the last non-settings view).
  const preSettingsViewRef = useRef<View>({ page: "empty" });
  const sourceEditorDirtyRef = useRef(false);
  const sourceEditorRevisionRef = useRef(0);
  const viewRef = useRef(view);
  viewRef.current = view;

  const confirmDiscardSourceEdits = () =>
    !sourceEditorDirtyRef.current ||
    window.confirm("You have unsaved changes in this file. Discard them and continue?");

  const setView = (v: View, confirmed = false): boolean => {
    const current = viewRef.current;
    if (!confirmed && editorWillUnmount(current, v) && !confirmDiscardSourceEdits()) {
      return false;
    }
    // Entering settings: remember the view we're leaving so closing returns there.
    if (v.page === "settings" && viewRef.current.page !== "settings") {
      preSettingsViewRef.current = viewRef.current;
    }
    viewRef.current = v;
    setViewState(v);
    localStorage.setItem("activeView", JSON.stringify(v));
    // Any user-initiated navigation cancels a scheduled focus
    // advance. The countdown is opt-in: once the user picks a
    // different session, the timer is no longer their intent.
    if (advanceTimerRef.current !== null) {
      window.clearTimeout(advanceTimerRef.current);
      advanceTimerRef.current = null;
    }
    pendingFocusAdvanceRef.current = null;
    setPendingFocusAdvance((current) => (current ? null : current));
    return true;
  };

  const closeSidebar = () => setSidebarOpen(false);

  /** Open a task's primary session; returns false when navigation was cancelled. */
  const openTask = useCallback((task: TaskView, confirmed = false) => {
    const sessionId = task.primarySessionId ?? task.sessionIds[0];
    if (!setView({ page: "session", projectId: task.projectId, worktreeId: task.worktreeId, sessionId }, confirmed)) {
      return false;
    }
    setActiveProjectId(task.projectId);
    closeSidebar();
    return true;
  }, []);

  /**
   * Next (design §8): mark the current task seen, then open the first queue
   * item in Needs attention → In Review order, skipping Running tasks.
   */
  const advancePastTask = useCallback(
    (sessionId: string | undefined) => {
      const current = tasksStore.taskForSession(sessionId);
      const next = pickNextTask(tasksRef.current, current?.id);
      if (next && !openTask(next)) return;
      if (current) {
        markTaskSeen(current.id)
          .then(tasksStore.applyTask)
          .catch((error: unknown) => toast.error(error instanceof Error ? error.message : "Failed to mark the task seen"));
      }
      if (!next) toast.info("No other tasks need you right now");
      // A merged or closed PR suggests Done; offer it as an accept action.
      else if (next.prSuggestion) {
        toast(`PR ${next.prSuggestion} — mark "${next.title}" Done?`, {
          action: { label: "Mark Done", onClick: () => void completeTaskRef.current(next) },
        });
      }
    },
    [openTask, tasksStore],
  );

  /**
   * Commit a scheduled focus advance: reorder the originating session,
   * then navigate to the queue's new first row. The target is resolved
   * here rather than when the countdown starts, so live queue changes
   * during those four seconds are respected.
   */
  const commitPendingAdvance = useCallback(() => {
    const pending = pendingFocusAdvanceRef.current;
    if (!pending) return;
    pendingFocusAdvanceRef.current = null;
    setPendingFocusAdvance(null);
    if (advanceTimerRef.current !== null) {
      window.clearTimeout(advanceTimerRef.current);
      advanceTimerRef.current = null;
    }
    advancePastTask(pending.sentFromSessionId);
  }, [advancePastTask]);

  /**
   * Cancel a scheduled focus advance: clear the pending state and
   * the timer. Safe to call when nothing is pending.
   */
  const cancelPendingAdvance = useCallback(() => {
    pendingFocusAdvanceRef.current = null;
    setPendingFocusAdvance(null);
    if (advanceTimerRef.current !== null) {
      window.clearTimeout(advanceTimerRef.current);
      advanceTimerRef.current = null;
    }
  }, []);

  // Clear the countdown on unmount so a stale timer doesn't fire
  // after the component is gone (hot reload, view change, etc.).
  useEffect(() => {
    return () => {
      if (advanceTimerRef.current !== null) {
        window.clearTimeout(advanceTimerRef.current);
        advanceTimerRef.current = null;
      }
      pendingFocusAdvanceRef.current = null;
    };
  }, []);

  const loadProjects = useCallback(() => {
    fetchProjects().then(setProjects);
  }, []);

  useEffect(loadProjects, [loadProjects]);

  // Project lifecycle event stream (issue #210). Subscribes when an
  // active project is set, refetches the relevant slice of state when
  // an event lands. The events themselves are "the data on disk
  // changed" — debounce a burst (e.g. session-add + first user_message
  // + a title pin) into a single refetch so the sidebar doesn't
  // thrash. The sidebar consumes `pendingProjectRefreshes` and does a
  // *targeted* refetch (one worktree's sessions, or one project's
  // worktrees) instead of re-walking every worktree on every event —
  // with many worktrees the old N+1 walk saturated the server with
  // parallel `GET /sessions?worktreeId=…` requests.
  //
  // We accumulate every scope touched during the debounce window into
  // a single payload rather than publishing only the final event.
  // The old full-reload behaviour made coalescing safe because every
  // worktree got walked anyway, but a targeted handler that only sees
  // the last event would silently drop earlier targets in the burst
  // (e.g. session_added in worktree A and session_added in worktree B
  // 20 ms apart would refresh only B). Tracking every scope costs
  // O(K) per burst (K = distinct targets in the window, typically 1)
  // and preserves the targeted-refresh benefit.
  type SessionScope = { projectId: string; worktreeId: string };
  type RefreshScopes = {
    counter: number;
    sessions: SessionScope[];
    worktrees: string[];
    hasProjectEvent: boolean;
  };
  const [pendingProjectRefreshes, setPendingProjectRefreshes] =
    useState<RefreshScopes | null>(null);
  const eventsCounterRef = useRef(0);
  const pendingSessionsRef = useRef<Map<string, SessionScope>>(new Map());
  const pendingWorktreesRef = useRef<Set<string>>(new Set());
  const pendingProjectsRef = useRef<boolean>(false);
  const eventsDebounceRef = useRef<number | null>(null);
  const sessionScopeKey = (s: SessionScope) =>
    `${s.projectId}\u0000${s.worktreeId}`;
  const scheduleEventsRefetch = useCallback((event: ProjectEvent) => {
    // Record this event's scope into the pending sets *before*
    // scheduling the debounced flush, so a burst that arrives within
    // the 50 ms window accumulates every target rather than just the
    // last one.
    switch (event.type) {
      case "session_added":
      case "session_removed":
      case "session_updated":
        pendingSessionsRef.current.set(
          sessionScopeKey({ projectId: event.projectId, worktreeId: event.worktreeId }),
          { projectId: event.projectId, worktreeId: event.worktreeId },
        );
        break;
      case "worktree_added":
      case "worktree_removed":
      case "worktree_updated":
        pendingWorktreesRef.current.add(event.projectId);
        break;
      case "project_added":
      case "project_updated":
      case "project_removed":
        pendingProjectsRef.current = true;
        break;
    }
    if (eventsDebounceRef.current !== null) {
      window.clearTimeout(eventsDebounceRef.current);
    }
    eventsDebounceRef.current = window.setTimeout(() => {
      eventsDebounceRef.current = null;
      // Project-lifecycle events change the sidebar's project list;
      // the rest live under an active project so the sidebar's
      // targeted refetch picks them up. Refreshing the projects list
      // triggers `loadAll` via its `projects` dep.
      if (pendingProjectsRef.current) {
        loadProjects();
      }
      const sessions = Array.from(pendingSessionsRef.current.values());
      const worktrees = Array.from(pendingWorktreesRef.current);
      const hasProjectEvent = pendingProjectsRef.current;
      pendingSessionsRef.current = new Map();
      pendingWorktreesRef.current = new Set();
      pendingProjectsRef.current = false;
      if (sessions.length === 0 && worktrees.length === 0 && !hasProjectEvent) {
        return;
      }
      eventsCounterRef.current += 1;
      setPendingProjectRefreshes({
        counter: eventsCounterRef.current,
        sessions,
        worktrees,
        hasProjectEvent,
      });
      // Issue #384: refresh the cached session-relationships
      // (parent + children) so a child session that just spawned
      // or finished in another tab is reflected in the floating
      // focus panel on the next render. The events stream is the
      // single source of truth for session lifecycle changes
      // (issue #210), so this is the canonical place to bump the
      // store from.
      bumpRelationshipsRefresh();
    }, 50);
  }, [loadProjects]);
  useEffect(() => {
    if (!activeProjectId) return;
    const source = subscribeProjectEvents(activeProjectId, scheduleEventsRefetch);
    return () => {
      source.close();
      if (eventsDebounceRef.current !== null) {
        window.clearTimeout(eventsDebounceRef.current);
        eventsDebounceRef.current = null;
      }
    };
  }, [activeProjectId, scheduleEventsRefetch]);

  /* Open the project's coordinator, creating it on first use (design §2.1). */
  const handleOpenCoordinator = async (projectId: string) => {
    try {
      const coordinator = await ensureCoordinator(projectId);
      if (coordinator.created) loadProjects();
      handleSelectSession(projectId, coordinator.sessionId, coordinator.worktreeId);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to open the coordinator");
    }
  };

  const handleOpenBoard = () => {
    if (setView({ page: "board" })) closeSidebar();
  };

  const handleSelectProject = (projectId: string) => {
    if (setView({ page: "session", projectId })) setActiveProjectId(projectId);
  };

  const handleSelectSession = (
    projectId: string,
    sessionId: string,
    worktreeId?: string
  ) => {
    if (setView({ page: "session", projectId, worktreeId, sessionId })) {
      setActiveProjectId(projectId);
      closeSidebar();
    }
  };

  /**
   * Open a conversation referenced by a `controller://` link in transcript
   * output. The URI always carries project/worktree/session, so navigation is
   * a direct, synchronous switch — no server resolution. If the target no
   * longer exists, SessionView renders an empty session view rather than
   * breaking.
   */
  const handleOpenConversation = useCallback((target: ControllerLinkTarget) => {
    handleSelectSession(target.projectId, target.sessionId, target.worktreeId);
  }, []);

  /**
   * Open a session referenced by a schedule run. The Schedules section
   * passes the run's `projectId` (the cross-project view can show schedules
   * from any project, not just the active one — issue #303 P2 review), and
   * we prefer that over `activeProjectId` so deep-links land in the right
   * project. `activeProjectId` is the fallback for callers that don't pass
   * it. Mirrors `handleOpenConversation` but tolerates a missing `worktreeId`.
   */
  const handleOpenSessionFromSchedule = useCallback(
    (params: {
      sessionId: string;
      worktreeId?: string;
      projectId?: string;
    }) => {
      const projectId = params.projectId ?? activeProjectId;
      if (!projectId) return;
      handleSelectSession(projectId, params.sessionId, params.worktreeId);
    },
    [activeProjectId]
  );

  /*
   * Open a worktree's PR tab in Controller. Stays on the current session when
   * it already belongs to that worktree; otherwise opens the fallback session
   * (or a new conversation). SessionView consumes the request and clears it.
   */
  const handleOpenPullRequest = (
    projectId: string,
    worktreeId: string,
    fallbackSessionId?: string
  ) => {
    const current = view.page === "session" &&
      view.projectId === projectId && view.worktreeId === worktreeId
      ? view.sessionId
      : fallbackSessionId;
    if (setView({ page: "session", projectId, worktreeId, sessionId: current })) {
      setActiveProjectId(projectId);
      setPrPanelRequest({ worktreeId, id: Date.now() });
      closeSidebar();
    }
  };

  const handleNewThread = (projectId: string, worktreeId?: string) => {
    if (setView({ page: "session", projectId, worktreeId })) {
      setActiveProjectId(projectId);
      closeSidebar();
    }
  };

  const handleProjectCreated = () => {
    loadProjects();
    setView({ page: "empty" });
    closeSidebar();
  };

  const handleProjectSaved = (project: Project) => {
    loadProjects();
    setView({ page: "session", projectId: project.id });
    closeSidebar();
  };

  /**
   * Open the dedicated archive view for a project. Used by the
   * sidebar's "Show archived" link under the project's worktree
   * list. The view is project-scoped — there is no cross-project
   * archive page — so the caller passes the project id and we
   * keep the navigation self-contained. We also flip
   * `activeProjectId` so the existing project-events SSE stream
   * keeps the sidebar in sync with the archive view: a restore
   * that happens in the archive view should re-add the row to the
   * sidebar without waiting for a manual refetch.
   */
  const handleShowArchived = (projectId: string) => {
    if (setView({ page: "archived-worktrees", projectId })) {
      setActiveProjectId(projectId);
      closeSidebar();
    }
  };

  const activeView = view;
  const currentTask = useTaskForSession(activeView.page === "session" ? activeView.sessionId : undefined) ?? null;

  // Leaving a task (opening another task's session, a non-task session, or
  // another view) marks it seen, so its unseen dot clears once you have
  // looked at it. Merely opening a task does not.
  const currentTaskId = currentTask?.id;
  const previousTaskIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const previousTaskId = previousTaskIdRef.current;
    previousTaskIdRef.current = currentTaskId;
    if (!previousTaskId || previousTaskId === currentTaskId) return;
    if (!tasksRef.current.find((task) => task.id === previousTaskId)?.unseen) return;
    markTaskSeen(previousTaskId)
      .then(tasksStore.applyTask)
      .catch((error: unknown) => console.warn("Failed to mark the task seen", error));
  }, [currentTaskId, tasksStore.applyTask]);

  // Clear the mobile diff summary whenever the active session changes
  // (or closes). SessionView re-syncs it via `onDiffSummary` once the
  // new session's diffs finish loading, so we just need to wipe the
  // stale value immediately on navigation.
  useEffect(() => {
    setMobileDiffSummary(null);
  }, [activeView.page === "session" ? activeView.sessionId : null]);

  const handleFocusSkip = () => {
    // If a countdown is already scheduled, `N` (and the **Next**
    // button) commit it immediately rather than skipping to a
    // *third* session.
    if (pendingFocusAdvance) {
      commitPendingAdvance();
      return;
    }
    advancePastTask(activeView.page === "session" ? activeView.sessionId : undefined);
  };

  // Toggle the post-reply auto-advance countdown. Persists to
  // localStorage so the choice survives reloads. Next, Stay, and Mark
  // Done are unaffected — they always work regardless of this
  // setting (Next is the manual escape hatch).
  //
  // Toggling OFF also cancels any in-flight countdown: the user has
  // just said "I want to stay on this session," so honoring a
  // 4-second-old auto-advance schedule contradicts that intent.
  const handleToggleAutoAdvance = useCallback(() => {
    const nextValue = !autoAdvance;
    setAutoAdvance(nextValue);
    try {
      window.localStorage.setItem(
        "controller.focus.autoAdvance",
        nextValue ? "true" : "false",
      );
    } catch {
      // localStorage can throw in private-mode browsers; the
      // in-memory state still flips for the rest of the session.
    }
    if (!nextValue) cancelPendingAdvance();
  }, [autoAdvance, cancelPendingAdvance]);

  const handleArchiveCurrentSession = () => {
    if (activeView.page !== "session" || !activeView.sessionId) return;
    setArchiveConfirmOpen(true);
  };

  const confirmArchiveCurrentSession = async () => {
    if (activeView.page !== "session" || !activeView.sessionId) return;
    const { projectId, worktreeId, sessionId } = activeView;

    try {
      await archiveSession(projectId, sessionId, worktreeId);
      setSidebarRefreshKey((key) => key + 1);
      void tasksStore.refresh();
      loadProjects();
      const stillViewingSession = viewRef.current.page === "session" &&
        viewRef.current.projectId === projectId &&
        viewRef.current.worktreeId === worktreeId &&
        viewRef.current.sessionId === sessionId;
      if (stillViewingSession) {
        setView({ page: "session", projectId, worktreeId });
      }
      toast.success("Session archived");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to archive session");
    }
  };

  /*
   * Move a task to Done (design §3): marks it seen, offers worktree removal
   * when nothing would be lost, and returns the updated task.
   */
  const completeTask = async (task: TaskView): Promise<TaskView | null> => {
    try {
      const done = await markTaskDone(task.id);
      tasksStore.applyTask(done);
      const offer = await fetchWorktreeRemovalOffer(task.id).catch(() => null);
      if (offer?.eligible) setWorktreeRemoval(done);
      return done;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to mark the task done");
      return null;
    }
  };

  completeTaskRef.current = completeTask;

  /* Done (design §8): move the current task to Done, then open the next one. */
  const handleFocusDone = async () => {
    if (activeView.page !== "session" || !activeView.sessionId) return;
    const task = currentTask;
    if (!task) {
      toast.info("This conversation is not part of a task");
      return;
    }
    if (task.status === "done") return;
    const sessionId = activeView.sessionId;
    const nextTask = pickNextTask(tasksRef.current.filter((candidate) => candidate.id !== task.id), task.id);
    const willUnmountEditor = focusDestinationNeedsConfirmation(
      activeView,
      nextTask
        ? {
            page: "session",
            projectId: nextTask.projectId,
            worktreeId: nextTask.worktreeId,
            sessionId: nextTask.primarySessionId ?? nextTask.sessionIds[0],
          }
        : undefined,
    );
    if (willUnmountEditor && !confirmDiscardSourceEdits()) return;
    const approvedRevision = sourceEditorRevisionRef.current;
    const wasDirtyAtApproval = sourceEditorDirtyRef.current;

    if (!(await completeTask(task))) return;
    if (!nextTask) {
      toast.success("All tasks handled");
      return;
    }
    const stillViewingSession = viewRef.current.page === "session" && viewRef.current.sessionId === sessionId;
    if (stillViewingSession && (!willUnmountEditor || confirmNewEditsAfterAwait(
      approvedRevision,
      sourceEditorRevisionRef.current,
      wasDirtyAtApproval,
      sourceEditorDirtyRef.current,
      confirmDiscardSourceEdits,
    ))) {
      openTask(nextTask, willUnmountEditor);
    }
  };

  /* "New session on this task": an empty session already attached to it. */
  const handleNewTaskSession = async (task: TaskView) => {
    try {
      const created = await createTaskSession(task.id);
      handleSelectSession(created.projectId, created.sessionId, created.worktreeId);
      setSidebarRefreshKey((key) => key + 1);
      void tasksStore.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to start a session on the task");
    }
  };

  const handleReopenTask = async (task: TaskView) => {
    try {
      tasksStore.applyTask(await reopenTask(task.id));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to reopen the task");
    }
  };

  const confirmWorktreeRemoval = async () => {
    const task = worktreeRemoval;
    setWorktreeRemoval(null);
    if (!task) return;
    try {
      await deleteWorktree(task.projectId, task.worktreeId);
      setSidebarRefreshKey((key) => key + 1);
      toast.success(`Removed worktree ${task.worktreeName}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to remove the worktree");
    }
  };

  // After the user sends a message, schedule an advance to the next
  // focus item rather than navigating immediately. The user just
  // committed a message, and bouncing them away from the originating
  // session before the in-flight user bubble can render is what made
  // the message look "lost" (issue #104). The countdown gives them
  // FOCUS_ADVANCE_COUNTDOWN_MS to see the bubble, with the **Stay**
  // chord (default ⌃S / Ctrl+S) or Esc for cancelling.
  //
  // The "sent from" session id is passed in so we can apply the
  // stay-put rule when the only pinned item is the one the user
  // just replied to (queue-of-one, no-op).
  //
  // When `autoAdvance` is off, replies stay on the current session —
  // the user has to hit Next (manual skip), Mark Done (removes from
  // queue), or re-enable the toggle. Staying does not reorder it.
  const handleFocusAdvanceAfterSend = useCallback(
    (sentFromSessionId: string) => {
      if (!autoAdvance) return;
      // Only schedule when another row exists, but deliberately do not
      // cache which row it is. The commit resolves the new first item
      // after demoting the current session and applying any live queue
      // updates that arrived during the countdown.
      if (!pickNextTask(tasksRef.current, tasksStore.taskForSession(sentFromSessionId)?.id)) return;
      // Replace any existing pending advance (the user sent again
      // before the previous countdown finished). The new origin
      // session is what matters; we restart the clock.
      if (advanceTimerRef.current !== null) {
        window.clearTimeout(advanceTimerRef.current);
      }
      const pendingAdvance = {
        sentFromSessionId,
        scheduledAt: Date.now(),
      };
      pendingFocusAdvanceRef.current = pendingAdvance;
      setPendingFocusAdvance(pendingAdvance);
      advanceTimerRef.current = window.setTimeout(() => {
        commitPendingAdvance();
      }, FOCUS_ADVANCE_COUNTDOWN_MS);
    },
    [
      autoAdvance,
      commitPendingAdvance,
      tasksStore,
    ],
  );

  // Sidebar resizing
  const sidebarResize = useResizablePanel({
    storageKey: "sidebarWidth",
    defaultWidth: 256, // w-64
    minWidth: 180,
    maxWidth: 480,
  });

  // Focus-queue keyboard shortcuts (defaults: ⌃N next, ⌃D done, ⌃S
  // stay, ⌃T toggle auto-advance; ⌃ on macOS, Ctrl off-mac). We
  // default to Ctrl rather than Cmd because Cmd collides with too
  // many macOS system shortcuts (Cmd+W, Cmd+Q, Cmd+R, …). The chord
  // for each action is read from `useShortcutBindings`, so users can
  // rebind them in Settings (issue #235). The matcher is strict
  // per-platform: a stored "ctrl-n" only fires on ⌃N on macOS, never
  // on ⌘N. Esc still blurs and (when not in an editable) cancels a
  // pending advance.
  useFocusShortcuts({
    bindings: shortcutBindings.bindings,
    onSkip: handleFocusSkip,
    onDone: handleFocusDone,
    onToggleAutoAdvance: handleToggleAutoAdvance,
    onCancelAdvance: pendingFocusAdvance ? cancelPendingAdvance : undefined,
    onCommitAdvance: pendingFocusAdvance ? commitPendingAdvance : undefined,
  });

  // Task-board navigation chords (design §8): Go to… palette, coordinator
  // of the current task's project (or the active project), and the board.
  useNavigationShortcuts({
    bindings: shortcutBindings.bindings,
    onOpenPalette: () => setPaletteOpen(true),
    onOpenCoordinator: () => {
      const projectId = currentTask?.projectId ?? activeProjectId;
      if (projectId) void handleOpenCoordinator(projectId);
      else toast.info("Open a project or task first");
    },
    onOpenBoard: handleOpenBoard,
  });

  const sessionViewKey =
    activeView.page === "session"
      ? `${activeView.projectId}:${activeView.worktreeId ?? "main"}`
      : "non-session";
  const mobileSessionId = activeView.page === "session" ? activeView.sessionId : undefined;
  useEffect(() => {
    setSessionSidebarOpen(false);
  }, [sessionViewKey, mobileSessionId]);
  const mobileHeaderProjectId =
    activeView.page === "session" ||
    activeView.page === "edit-project" ||
    activeView.page === "archived-worktrees"
      ? activeView.projectId
      : null;
  const mobileHeaderTitle =
    activeView.page === "archived-worktrees"
      ? `Archived · ${projects.find((project) => project.id === mobileHeaderProjectId)?.name ?? "project"}`
      : projects.find((project) => project.id === mobileHeaderProjectId)?.name ?? "Controller";
  const showSessionHeading = activeView.page === "session" && Boolean(activeView.sessionId);
  const currentMobileHeading = showSessionHeading && mobileSessionHeading?.sessionId === activeView.sessionId
    ? mobileSessionHeading
    : null;

  return (
    <div className="flex h-dvh w-full bg-background text-foreground">
      {sidebarOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/50 md:hidden"
          onClick={closeSidebar}
        />
      )}

        <div
        className={`fixed inset-y-0 left-0 z-40 transform transition-transform duration-200 ease-in-out md:relative md:translate-x-0 ${
          sidebarOpen ? "translate-x-0" : "-translate-x-full"
        }`}
        style={{ width: `${sidebarResize.width}px`, minWidth: `${sidebarResize.width}px` }}
      >
        <Sidebar
          projects={projects}
          activeProjectId={activeProjectId}
          activeWorktreeId={activeView.page === "session" ? activeView.worktreeId : undefined}
          activeSessionId={activeView.page === "session" ? activeView.sessionId : undefined}
          onSelectProject={handleSelectProject}
          onSelectSession={handleSelectSession}
          onNewThread={handleNewThread}
          onOpenPullRequest={handleOpenPullRequest}
          onNewProject={() => {
            if (setView({ page: "new-project" })) closeSidebar();
          }}
          onEditProject={(projectId) => {
            if (setView({ page: "edit-project", projectId })) closeSidebar();
          }}
          onShowArchived={handleShowArchived}
          onProjectsChanged={loadProjects}
          onSettings={() => {
            if (setView({ page: "settings", section: "agents" })) closeSidebar();
          }}
          onBeforeRemove={(target) => {
            if (view.page !== "session" || view.projectId !== target.projectId) return true;
            if (target.worktreeId && view.worktreeId !== target.worktreeId) return true;
            return confirmDiscardSourceEdits();
          }}
          tasks={tasksStore.tasks}
          boardOpen={activeView.page === "board"}
          onOpenBoard={handleOpenBoard}
          onOpenTask={(task) => openTask(task)}
          onMarkTaskDone={(task) => void completeTask(task)}
          onOpenTaskPullRequest={(task) =>
            handleOpenPullRequest(task.projectId, task.worktreeId, task.primarySessionId)
          }
          onOpenCoordinator={(projectId) => void handleOpenCoordinator(projectId)}
          refreshKey={sidebarRefreshKey}
          pendingProjectRefreshes={pendingProjectRefreshes}
        />
      </div>

      {/* Sidebar resize handle — desktop only */}
      <div
        {...sidebarResize.handleProps}
        className={`hidden md:flex w-1.5 cursor-col-resize shrink-0 items-center justify-center bg-transparent hover:bg-border/50 active:bg-border transition-colors ${
          sidebarResize.dragging ? "bg-border" : ""
        }`}
      />

      <main className="flex flex-1 flex-col min-h-0 min-w-0">
        <div className="flex h-12 shrink-0 items-center gap-1 border-b border-border bg-background px-3 md:hidden">
          <button
            onClick={() => {
              setSessionSidebarOpen(false);
              setSidebarOpen(!sidebarOpen);
            }}
            className="shrink-0 rounded-md border-l border-border p-2 pl-3 text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
          >
            {sidebarOpen ? (
              <X className="h-5 w-5" />
            ) : (
              <Menu className="h-5 w-5" />
            )}
          </button>
          <span className="ml-3 min-w-0 flex-1">
            <span className="block truncate text-sm font-medium">
              {showSessionHeading ? currentMobileHeading?.title ?? "Untitled conversation" : mobileHeaderTitle}
            </span>
            {showSessionHeading && (
              <span className="block truncate text-[11px] text-muted-foreground">
                {currentMobileHeading?.context ?? mobileHeaderTitle}
              </span>
            )}
          </span>
          {mobileDiffSummary && (
            <span className="shrink-0 font-mono text-xs">
              <span className="text-green-400/90">+{mobileDiffSummary.added}</span>{" "}
              <span className="text-red-400/90">-{mobileDiffSummary.deleted}</span>
            </span>
          )}
          {activeView.page === "session" && activeView.sessionId && (
            <button
              ref={sessionSidebarTriggerRef}
              onClick={() => {
                setSidebarOpen(false);
                setSessionSidebarOpen((open) => !open);
              }}
              className="shrink-0 rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
              title="Session sidebar"
              aria-label="Session sidebar"
              aria-expanded={sessionSidebarOpen}
            >
              <PanelRight className="h-4 w-4" />
            </button>
          )}
        </div>

        <AppErrorBoundary resetKey={JSON.stringify(activeView)}>
        {activeView.page === "empty" && (
          <div className="flex flex-1 items-center justify-center p-4">
            <div className="text-center">
              <h2 className="text-lg font-medium text-muted-foreground">
                Select a project or create a new one
              </h2>
            </div>
          </div>
        )}

        {activeView.page === "new-project" && (
          <ProjectSetup
            onCreated={handleProjectCreated}
            onCancel={() => setView({ page: "empty" })}
          />
        )}

        {activeView.page === "edit-project" && (() => {
          const project = projects.find((p) => p.id === activeView.projectId);
          if (!project) return null;
          return (
            <EditProject
              key={project.id}
              project={project}
              onSaved={handleProjectSaved}
              onCancel={() => setView({ page: "session", projectId: activeView.projectId })}
            />
          );
        })()}

        {activeView.page === "session" && (
          <SessionView
            key={sessionViewKey}
            projectId={activeView.projectId}
            sessionId={activeView.sessionId}
            worktreeId={activeView.worktreeId}
            projectTaskQueue={<TaskQueue tasks={tasksStore.tasks} projectId={activeView.projectId} boardOpen={false} onOpenBoard={handleOpenBoard} onOpenTask={openTask} onMarkDone={(task) => void completeTask(task)} onOpenPullRequest={(task) => handleOpenPullRequest(task.projectId, task.worktreeId, task.primarySessionId)} />}
            project={projects.find((p) => p.id === activeView.projectId)}
            mobileSidebarOpen={sessionSidebarOpen}
            mobileSidebarTriggerRef={sessionSidebarTriggerRef}
            onMobileSidebarClose={() => setSessionSidebarOpen(false)}
            onMobileHeadingChange={setMobileSessionHeading}
            onSessionCreated={(sessionId) => {
              setView({
                page: "session",
                projectId: activeView.projectId,
                worktreeId: activeView.worktreeId,
                sessionId,
              });
              loadProjects();
            }}
            onBackgroundComplete={(sessionId) => {
              loadProjects();
            }}
            prPanelRequestId={
              prPanelRequest && prPanelRequest.worktreeId === activeView.worktreeId
                ? prPanelRequest.id
                : undefined
            }
            onPrPanelRequestHandled={() => setPrPanelRequest(null)}
            shortcutBindings={shortcutBindings.bindings}
            autoAdvance={autoAdvance}
            onToggleAutoAdvance={handleToggleAutoAdvance}
            onFocusDone={handleFocusDone}
            onFocusSkip={handleFocusSkip}
            task={currentTask}
            onTaskChange={tasksStore.applyTask}
            onReopenTask={(task) => void handleReopenTask(task)}
            onNewTaskSession={(task) => void handleNewTaskSession(task)}
            onOpenConversation={(target) => { void loadProjects(); handleOpenConversation(target); }}
            onTitleChange={() => setSidebarRefreshKey((key) => key + 1)}
            onArchive={handleArchiveCurrentSession}
            onDiffSummary={setMobileDiffSummary}
            onSourceEditorDirtyChange={(dirty) => {
              sourceEditorDirtyRef.current = dirty;
            }}
            onSourceEditorDraftEdit={() => {
              sourceEditorRevisionRef.current += 1;
            }}
            onFocusAdvanceAfterSend={handleFocusAdvanceAfterSend}
            focusAdvanceCountdown={
              pendingFocusAdvance
                ? {
                    sentFromSessionId: pendingFocusAdvance.sentFromSessionId,
                    scheduledAt: pendingFocusAdvance.scheduledAt,
                    durationMs: FOCUS_ADVANCE_COUNTDOWN_MS,
                    onCancel: cancelPendingAdvance,
                  }
                : null
            }
          />
        )}

        {activeView.page === "settings" && (
          <SettingsPage
            section={activeView.section}
            onSectionChange={(section) => setView({ page: "settings", section })}
            onClose={() => setView(preSettingsViewRef.current)}
            projectId={activeProjectId ?? undefined}
            onOpenSession={handleOpenSessionFromSchedule}
          />
        )}

        {activeView.page === "board" && (
          <TaskBoard
            onOpenTask={(task) => openTask(task)}
            onMarkDone={(task) => void completeTask(task)}
            onReopen={(task) => void handleReopenTask(task)}
            onOpenPullRequest={(task) =>
              handleOpenPullRequest(task.projectId, task.worktreeId, task.primarySessionId)
            }
          />
        )}

        {activeView.page === "archived-worktrees" && (
          <ArchivedWorktrees
            projectId={activeView.projectId}
            projectName={
              projects.find((p) => p.id === activeView.projectId)?.name
            }
            onClose={() => setView({ page: "session", projectId: activeView.projectId })}
          />
        )}
        </AppErrorBoundary>

        <StatusBar />
      </main>

      <CommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        projects={projects}
        tasks={tasksStore.tasks}
        onOpenCoordinator={(projectId) => void handleOpenCoordinator(projectId)}
        onOpenBoard={handleOpenBoard}
        boardShortcut={shortcutBindings.bindings?.openBoard ? formatChord(shortcutBindings.bindings.openBoard, isMacPlatform()) : undefined}
        onOpenTask={(task) => openTask(task)}
      />

      <AlertDialog open={worktreeRemoval !== null} onOpenChange={(open) => { if (!open) setWorktreeRemoval(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove the worktree too?</AlertDialogTitle>
            <AlertDialogDescription>
              {worktreeRemoval
                ? `"${worktreeRemoval.title}" is done. Its worktree ${worktreeRemoval.worktreeName} is clean and its branch is pushed or merged. The conversation history is kept.`
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep worktree</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void confirmWorktreeRemoval()}>
              Remove worktree
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={archiveConfirmOpen} onOpenChange={setArchiveConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Archive this session?</AlertDialogTitle>
            <AlertDialogDescription>
              You can find it later in the archived sessions view.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={confirmArchiveCurrentSession}
            >
              Archive
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
