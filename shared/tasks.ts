/*
 * Task model shared by the server, the renderer, and the tests.
 *
 * A task is the unit of delegated work: one worktree, a primary session,
 * any extra sessions attached to it, a title, and a Markdown description.
 * Only `doneAt` is stored as status; Needs attention / Running / In Review
 * are derived from the live state of the task's sessions (see
 * `docs/design/task-board.md` §3). Keep this module free of DOM and Node
 * dependencies so every surface derives status and queue order with
 * identical rules.
 */

/** Who created a task. */
export type TaskCreator =
  | { kind: "user" }
  | { kind: "coordinator"; sessionId: string }
  | { kind: "task"; taskId: string; sessionId: string }
  | { kind: "schedule"; scheduleId: string };

export interface TaskVerification {
  revision: string;
  attempt: string;
  evidence: string;
  verifierId: string;
  reviewerId?: string;
  review?: { passed: boolean; findings: string };
  stage: "verify" | "review" | "recheck" | "revise" | "approved" | "blocked";
  findings?: string;
  followUp?: string;
  dispatched?: boolean;
}

/** The persisted task record (`<controllerHome>/tasks/<taskId>.json`). */
export interface Task {
  statusTransitions?: Array<
    | { kind: "ready" | "done"; id: string }
    | { kind: "follow-up"; id: string; sessionId: string; detail: string }
  >;
  id: string;
  projectId: string;
  worktreeId: string;
  /*
   * The session created together with the task. Absent only during the
   * short window in which `tasks create` has written the record but the
   * first session has not reported its id yet.
   */
  primarySessionId?: string;
  /* The primary session plus any extra sessions attached to the task. */
  sessionIds: string[];
  title: string;
  description: string;
  createdBy: TaskCreator;
  parentTaskId?: string;
  createdAt: string;
  /* The only stored status. Set when the task moves to Done. */
  doneAt?: string;
  /* When the user last marked the task seen (Next or Done). */
  lastSeenAt?: string;
  prUrl?: string;
  verification?: TaskVerification;
}

export type TaskStatus = "needs_attention" | "running" | "in_review" | "done";

export const TASK_STATUSES: readonly TaskStatus[] = [
  "needs_attention",
  "running",
  "in_review",
  "done",
];

export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  needs_attention: "Needs attention",
  running: "Running",
  in_review: "In Review",
  done: "Done",
};

export function isTaskStatus(value: string): value is TaskStatus {
  return (TASK_STATUSES as readonly string[]).includes(value);
}

/** Live signals for one session, gathered by the server per request. */
export interface SessionActivitySignals {
  sessionId: string;
  lastActiveAt: string;
  /* Waiting on the user: a tool approval or a structured-input question. */
  awaitingInput: boolean;
  /* The session's last turn ended in an error (includes provider stops). */
  errored: boolean;
  /* The agent process is working on a turn. */
  active: boolean;
  /* A turn is queued and will run once the session is idle. */
  queued: boolean;
  /* A delayed wake or an active goal will produce a follow-up turn. */
  followUpPending: boolean;
}

/** Derived per-session state, used for the session rows in the details panel. */
export type SessionActivityState = "needs_attention" | "running" | "idle";

export function deriveSessionState(signals: SessionActivitySignals): SessionActivityState {
  if (signals.awaitingInput || signals.errored) return "needs_attention";
  if (signals.active || signals.queued || signals.followUpPending) return "running";
  return "idle";
}

/**
 * Derive the board column for a task (design §3, first match wins):
 * Done when `doneAt` is set; Needs attention when any session waits on the
 * user or errored; Running when any session is working or has a pending
 * turn; otherwise In Review.
 */
export function deriveTaskStatus(
  task: Pick<Task, "doneAt" | "verification">,
  sessions: readonly SessionActivitySignals[],
): TaskStatus {
  if (task.doneAt) return "done";
  if (task.verification?.stage === "blocked") return "needs_attention";
  const states = sessions.map(deriveSessionState);
  if (states.includes("needs_attention")) return "needs_attention";
  if (states.includes("running")) return "running";
  return "in_review";
}

/** Latest activity across the task's sessions; falls back to `createdAt`. */
export function latestTaskActivity(
  task: Pick<Task, "createdAt">,
  sessions: readonly Pick<SessionActivitySignals, "lastActiveAt">[],
): string {
  let latest = task.createdAt;
  let latestMs = Date.parse(latest) || 0;
  for (const session of sessions) {
    const ms = Date.parse(session.lastActiveAt);
    if (Number.isFinite(ms) && ms > latestMs) {
      latest = session.lastActiveAt;
      latestMs = ms;
    }
  }
  return latest;
}

/** Unseen when the latest activity is newer than the last time the user marked it seen. */
export function isTaskUnseen(
  task: Pick<Task, "lastSeenAt">,
  latestActivityAt: string,
): boolean {
  if (!task.lastSeenAt) return true;
  return Date.parse(latestActivityAt) > Date.parse(task.lastSeenAt);
}

/** One session of a task as served to clients. */
export interface TaskSessionView {
  id: string;
  title?: string;
  provider?: string;
  createdAt: string;
  lastActiveAt: string;
  state: SessionActivityState;
}

/** A merged or closed PR suggests moving the task to Done (design §3). */
export type TaskPrSuggestion = "merged" | "closed";

/** A task plus everything a client needs to render it. */
export interface TaskView extends Task {
  verificationFailure?: { id: string; text: string };
  status: TaskStatus;
  unseen: boolean;
  latestActivityAt: string;
  projectName: string;
  worktreeName: string;
  worktreePath?: string;
  branch?: string;
  /* `removed` once the worktree was archived; the task keeps its history. */
  worktreePresence: "active" | "missing" | "removed" | "unknown";
  /* Provider of the primary session, for the queue/card icon. */
  provider?: string;
  pr?: { number: number; state: "OPEN" | "CLOSED" | "MERGED"; url: string };
  prSuggestion?: TaskPrSuggestion;
  sessions: TaskSessionView[];
  childTaskIds: string[];
  /* Main worktree of the project, for linking a coordinator creator. */
  mainWorktreeId?: string;
}

/** The PR suggestion for a task: only for non-Done tasks whose PR is merged or closed. */
export function taskPrSuggestion(
  task: Pick<Task, "doneAt">,
  pr: TaskView["pr"] | undefined,
): TaskPrSuggestion | undefined {
  if (task.doneAt || !pr) return undefined;
  if (pr.state === "MERGED") return "merged";
  if (pr.state === "CLOSED") return "closed";
  return undefined;
}

type QueueTask = Pick<TaskView, "id" | "status" | "unseen" | "latestActivityAt" | "lastSeenAt">;

/** Sections of the sidebar task queue, in display order. */
export interface TaskQueueSections<T extends QueueTask> {
  needsAttention: T[];
  inReview: T[];
  running: T[];
}

const time = (iso: string | undefined): number => (iso ? Date.parse(iso) || 0 : 0);

/**
 * Split active tasks into the queue's sections (design §4):
 *   - Needs attention: oldest activity first (waiting longest).
 *   - In Review: unseen first, newest first; then seen, oldest seen first.
 *   - Running: oldest activity first, so the newest run sits at the bottom.
 * Done tasks are excluded. Ties keep the input order (Array#sort is stable).
 */
export function buildTaskQueue<T extends QueueTask>(tasks: readonly T[]): TaskQueueSections<T> {
  const byActivityAsc = (a: T, b: T) => time(a.latestActivityAt) - time(b.latestActivityAt);
  const needsAttention = tasks.filter((t) => t.status === "needs_attention").sort(byActivityAsc);
  const unseenReview = tasks
    .filter((t) => t.status === "in_review" && t.unseen)
    .sort((a, b) => time(b.latestActivityAt) - time(a.latestActivityAt));
  const seenReview = tasks
    .filter((t) => t.status === "in_review" && !t.unseen)
    .sort((a, b) => time(a.lastSeenAt) - time(b.lastSeenAt));
  const running = tasks.filter((t) => t.status === "running").sort(byActivityAsc);
  return { needsAttention, inReview: [...unseenReview, ...seenReview], running };
}

/** The queue flattened in display order. */
export function sortTaskQueue<T extends QueueTask>(tasks: readonly T[]): T[] {
  const { needsAttention, inReview, running } = buildTaskQueue(tasks);
  return [...needsAttention, ...inReview, ...running];
}

/**
 * The task Next opens (design §8): the first queue item in Needs attention →
 * In Review unseen → In Review seen order, skipping Running tasks and the
 * task the user is on. Callers mark the current task seen first, so it sinks
 * into the seen part of In Review before this runs.
 */
export function pickNextTask<T extends QueueTask>(
  tasks: readonly T[],
  currentTaskId: string | undefined,
): T | null {
  const { needsAttention, inReview } = buildTaskQueue(tasks);
  return [...needsAttention, ...inReview].find((t) => t.id !== currentTaskId) ?? null;
}

/** `controller://` link to a task's primary session. */
export function taskSessionUri(task: Pick<Task, "projectId" | "worktreeId">, sessionId: string): string {
  return `controller://project/${task.projectId}/worktree/${task.worktreeId}/session/${sessionId}`;
}

export const TASK_COMMENT_MAX_LENGTH = 20000;
export interface TaskComment {
  id: string;
  body: string;
  createdAt: string;
  authorKind?: "user";
  sessionId?: string;
}
