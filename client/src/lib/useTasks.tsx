import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { fetchTaskForSession, fetchTasks, importTaskSeenAt, type TaskView } from "../api.ts";
import { migrateLegacyRadarSeen } from "./legacy-radar-seen.ts";

/*
 * Shared store for the active (non-Done) tasks behind the sidebar queue,
 * Next/Done, the details panel, and the board.
 *
 * Task status is derived on the server from live session state (runs,
 * approvals, queued turns), and much of that changes without a task write,
 * so the store polls. Mutations hand their server response to `applyTask`
 * so the UI updates without waiting for the next poll.
 */

const POLL_INTERVAL_MS = 3000;

export interface TasksStore {
  /* Active tasks, newest first. */
  tasks: TaskView[];
  loaded: boolean;
  refresh: () => Promise<void>;
  /* Merge a task returned by a mutation; Done tasks leave the active list. */
  applyTask: (task: TaskView) => void;
  /* The active task a session belongs to, if any. */
  taskForSession: (sessionId: string | undefined) => TaskView | undefined;
  /* Tasks this client moved to Done, so their sessions still resolve. */
  recentlyDone: Map<string, TaskView>;
}

const TasksContext = createContext<TasksStore | null>(null);

export function TasksProvider({ children }: { children: ReactNode }) {
  const [tasks, setTasks] = useState<TaskView[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [recentlyDone, setRecentlyDone] = useState<Map<string, TaskView>>(() => new Map());
  const inFlight = useRef(false);

  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      setTasks(await fetchTasks({ done: false }));
      setLoaded(true);
    } finally {
      inFlight.current = false;
    }
  }, []);

  useEffect(() => {
    // Import the radar seen state before the first load so backfilled tasks
    // don't all flash as unseen.
    migrateLegacyRadarSeen(window.localStorage, importTaskSeenAt)
      .catch((error: unknown) => console.warn("Radar seen-state import failed; will retry", error))
      .finally(() => {
        refresh().catch((error: unknown) => console.warn("Failed to load tasks", error));
      });
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") refresh().catch(() => {});
    }, POLL_INTERVAL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh().catch(() => {});
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);

  const applyTask = useCallback((task: TaskView) => {
    setRecentlyDone((current) => {
      if (task.status !== "done" && !current.has(task.id)) return current;
      const next = new Map(current);
      if (task.status === "done") next.set(task.id, task);
      else next.delete(task.id);
      return next;
    });
    setTasks((current) => {
      const rest = current.filter((candidate) => candidate.id !== task.id);
      if (task.status === "done") return rest;
      const index = current.findIndex((candidate) => candidate.id === task.id);
      if (index === -1) return [task, ...rest];
      const next = [...current];
      next[index] = task;
      return next;
    });
  }, []);

  const bySession = useMemo(() => {
    const map = new Map<string, TaskView>();
    for (const task of tasks) for (const sessionId of task.sessionIds) map.set(sessionId, task);
    return map;
  }, [tasks]);

  const taskForSession = useCallback(
    (sessionId: string | undefined) => (sessionId ? bySession.get(sessionId) : undefined),
    [bySession]
  );

  const value = useMemo<TasksStore>(
    () => ({ tasks, loaded, refresh, applyTask, taskForSession, recentlyDone }),
    [tasks, loaded, refresh, applyTask, taskForSession, recentlyDone]
  );
  return <TasksContext.Provider value={value}>{children}</TasksContext.Provider>;
}

export function useTasks(): TasksStore {
  const store = useContext(TasksContext);
  if (!store) throw new Error("useTasks must be used inside <TasksProvider>");
  return store;
}

/**
 * The task a session belongs to, including Done tasks: active tasks come
 * from the store. Refresh an open Done task alongside the active list so
 * sessions attached to it appear without reopening the task.
 * `undefined` while loading, `null` when the session is not a task's.
 */
export function useTaskForSession(sessionId: string | undefined): TaskView | null | undefined {
  const { taskForSession, recentlyDone, loaded, tasks } = useTasks();
  const active = taskForSession(sessionId);
  const done = useMemo(
    () => (sessionId ? [...recentlyDone.values()].find((task) => task.sessionIds.includes(sessionId)) : undefined),
    [recentlyDone, sessionId]
  );
  const [fetched, setFetched] = useState<{ sessionId: string; task: TaskView | null } | null>(null);
  const lookup = fetched?.sessionId === sessionId ? fetched?.task : undefined;
  const needsLookup = Boolean(sessionId) && loaded && !active;
  const refreshDone = done || lookup?.status === "done" ? tasks : undefined;
  useEffect(() => {
    if (!needsLookup || !sessionId) return;
    let cancelled = false;
    fetchTaskForSession(sessionId)
      .then((task) => {
        if (!cancelled) setFetched({ sessionId, task });
      })
      .catch((error: unknown) => console.warn("Failed to load the session's task", error));
    return () => {
      cancelled = true;
    };
  }, [needsLookup, sessionId, refreshDone]);
  if (!sessionId) return null;
  if (active) return active;
  if (done && lookup?.status !== "done") return done;
  return lookup;
}
