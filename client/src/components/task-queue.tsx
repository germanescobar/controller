import { ServerIndicator } from "./server-indicator";
import { useMemo, type ReactNode } from "react";
import { AlertCircle, CheckCircle2, LayoutGrid, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { PullRequestBadge } from "@/components/PullRequestBadge";
import { SessionProviderIcon } from "@/components/provider-icon";
import { buildTaskQueue, type TaskView } from "../../../shared/tasks.ts";

/*
 * Sidebar task queue (design §4): replaces On radar and spans every
 * project. Sections, in order: Needs attention (oldest first), In Review
 * (unseen newest first, then seen oldest-seen first), and Running.
 * Coordinators are never tasks, so they never appear here.
 */

interface TaskQueueProps {
  tasks: TaskView[];
  callAction?: ReactNode;
  projectId?: string;
  compact?: boolean;
  showBoard?: boolean;
  activeSessionId?: string;
  boardOpen: boolean;
  onOpenBoard: () => void;
  onOpenTask: (task: TaskView) => void;
  onMarkDone: (task: TaskView) => void;
  onOpenPullRequest: (task: TaskView) => void;
}

export const sidebarActionClass = "flex min-h-10 items-center gap-2 rounded-md px-3 py-2 text-sm transition-colors";

export function TaskQueue({
  tasks,
  callAction,
  projectId,
  compact = false,
  showBoard = true,
  activeSessionId,
  boardOpen,
  onOpenBoard,
  onOpenTask,
  onMarkDone,
  onOpenPullRequest,
}: TaskQueueProps) {
  const sections = useMemo(() => buildTaskQueue(projectId ? tasks.filter((task) => task.projectId === projectId) : tasks), [tasks, projectId]);
  const empty =
    sections.needsAttention.length + sections.inReview.length + sections.running.length === 0;
  return (
    <div className={cn("flex flex-col pb-3", compact && "pb-0")} data-testid="task-queue">
      {callAction}
      {showBoard && <button
        type="button"
        onClick={onOpenBoard}
        className={cn(
          sidebarActionClass, !callAction && "mt-3",
          boardOpen
            ? "bg-sidebar-accent text-sidebar-foreground"
            : "text-sidebar-foreground/80 hover:bg-sidebar-accent",
        )}
      >
        <LayoutGrid className="h-4 w-4 text-muted-foreground" />
        <span>Task Board</span>
      </button>}
      {empty ? (
        <span className="px-3 py-2 text-xs text-muted-foreground">No active tasks</span>
      ) : null}
      <QueueSection title="Needs attention" tasks={sections.needsAttention} {...{ compact, activeSessionId, onOpenTask, onMarkDone, onOpenPullRequest }} />
      <QueueSection title="In Review" tasks={sections.inReview} {...{ compact, activeSessionId, onOpenTask, onMarkDone, onOpenPullRequest }} />
      <QueueSection title="Running" tasks={sections.running} {...{ compact, activeSessionId, onOpenTask, onMarkDone, onOpenPullRequest }} />
    </div>
  );
}

function QueueSection({
  compact,
  title,
  tasks,
  activeSessionId,
  onOpenTask,
  onMarkDone,
  onOpenPullRequest,
}: {
  compact: boolean;
  title: string;
  tasks: TaskView[];
  activeSessionId?: string;
  onOpenTask: (task: TaskView) => void;
  onMarkDone: (task: TaskView) => void;
  onOpenPullRequest: (task: TaskView) => void;
}) {
  if (tasks.length === 0) return null;
  return (
    <div className="flex flex-col gap-0.5" data-testid={`task-queue-section-${title}`}>
      <span className={cn("px-3 pb-1 pt-3 text-[11px] font-medium uppercase tracking-wider text-muted-foreground", compact && "px-2 pt-1.5")}>
        {title} <span className="text-muted-foreground/70">{tasks.length}</span>
      </span>
      {tasks.map((task) => (
        <TaskQueueRow
          key={task.id}
          task={task}
          compact={compact}
          active={Boolean(activeSessionId && task.sessionIds.includes(activeSessionId))}
          onOpen={() => onOpenTask(task)}
          onMarkDone={() => onMarkDone(task)}
          onOpenPullRequest={() => onOpenPullRequest(task)}
        />
      ))}
    </div>
  );
}

function TaskQueueRow({
  compact,
  task,
  active,
  onOpen,
  onMarkDone,
  onOpenPullRequest,
}: {
  compact: boolean;
  task: TaskView;
  active: boolean;
  onOpen: () => void;
  onMarkDone: () => void;
  onOpenPullRequest: () => void;
}) {
  return (
    <div className="group/task flex items-center">
      <button
        type="button"
        onClick={onOpen}
        className={cn(
          "flex min-w-0 flex-1 items-start justify-between gap-2 rounded-md px-3 py-2 text-left text-sm transition-colors",
          compact && "px-2 py-1.5",
          active
            ? "bg-sidebar-accent text-sidebar-foreground"
            : "text-sidebar-foreground/80 hover:bg-sidebar-accent",
        )}
      >
        <span className="flex min-w-0 flex-1 items-start gap-2">
          <SessionProviderIcon
            provider={task.provider}
            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground"
          />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-left" title={task.title}>{task.title}</span>
            <span className="flex min-w-0 items-center gap-2 text-[11px] text-muted-foreground">
              <span className="min-w-0 flex-1 truncate text-left">
                {task.projectName} / {task.worktreeName}
              </span>
              <ServerIndicator projectId={task.projectId} worktreeId={task.worktreeId} />
              {task.pr && (
                <PullRequestBadge
                  nested
                  number={task.pr.number}
                  state={task.pr.state}
                  onClick={onOpenPullRequest}
                  className="text-[11px]"
                />
              )}
            </span>
          </span>
        </span>
        <TaskIndicator task={task} />
        <span
          role="button"
          tabIndex={0}
          onClick={(event) => {
            event.stopPropagation();
            onMarkDone();
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            event.stopPropagation();
            onMarkDone();
          }}
          className="inline-flex shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:text-sidebar-foreground md:hidden md:group-hover/task:inline-flex"
          title="Mark done"
          aria-label={`Mark ${task.title} done`}
        >
          <CheckCircle2 className="h-3.5 w-3.5" />
        </span>
      </button>
    </div>
  );
}

export function RunningIndicator({ className }: { className?: string }) {
  return <Loader2 className={cn("h-3 w-3 shrink-0 animate-spin text-muted-foreground", className)} aria-label="Running" />;
}

/* Spinner while running, alert while waiting on the user, dot when unseen. */
export function TaskIndicator({ task, className }: { task: TaskView; className?: string }) {
  const hideOnHover = "md:group-hover/task:hidden";
  if (task.status === "running") {
    return <RunningIndicator className={cn("mt-0.5", hideOnHover, className)} />;
  }
  if (task.status === "needs_attention") {
    return <AlertCircle className={cn("mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500", hideOnHover, className)} aria-label="Needs attention" />;
  }
  if (task.unseen) {
    return <span className={cn("mt-1.5 h-2 w-2 shrink-0 rounded-full bg-blue-500", hideOnHover, className)} aria-label="Unseen activity" />;
  }
  return null;
}
