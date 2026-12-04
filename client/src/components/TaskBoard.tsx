import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Plus } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { PullRequestBadge } from "@/components/PullRequestBadge";
import { SessionProviderIcon } from "@/components/provider-icon";
import { TaskIndicator } from "@/components/task-queue";
import { fetchTasks, type TaskView } from "../api.ts";
import { useTasks } from "../lib/useTasks.tsx";
import {
  BOARD_COLUMNS,
  boardDropAction,
  boardKeyDirection,
  buildBoardColumns,
  formatRelativeTime,
  moveBoardSelection,
  selectedBoardTask,
  type BoardColumns,
  type BoardSelection,
} from "../lib/task-board.ts";
import { TASK_STATUS_LABELS, type TaskStatus } from "../../../shared/tasks.ts";

/*
 * The global task board (design §6): Needs attention · Running · In Review
 * · Done across every project. Cards can be dragged onto Done, or out of
 * Done to reopen; the other columns are derived and do not accept drops.
 * Done is history, so it starts collapsed and pages in.
 *
 * Keyboard (while the board has focus): arrows or h/j/k/l move between
 * cards, Enter opens the selected task, and d marks it Done.
 */

const DONE_PAGE_SIZE = 20;
const DRAG_MIME = "application/x-controller-task";

interface TaskBoardProps {
  onOpenTask: (task: TaskView) => void;
  onMarkDone: (task: TaskView) => void;
  onReopen: (task: TaskView) => void;
  onOpenPullRequest: (task: TaskView) => void;
  onNewTask: () => void;
}

export function TaskBoard({ onOpenTask, onMarkDone, onReopen, onOpenPullRequest, onNewTask }: TaskBoardProps) {
  const { tasks, recentlyDone } = useTasks();
  const [doneOpen, setDoneOpen] = useState(false);
  const [doneTasks, setDoneTasks] = useState<TaskView[]>([]);
  const [doneVisible, setDoneVisible] = useState(DONE_PAGE_SIZE);
  const [dropTarget, setDropTarget] = useState<TaskStatus | null>(null);
  const [selection, setSelection] = useState<BoardSelection | null>(null);
  const boardRef = useRef<HTMLDivElement>(null);

  // Focus the board on open so navigation keys work right away.
  useEffect(() => {
    boardRef.current?.focus();
  }, []);

  const loadDone = useCallback(() => {
    fetchTasks({ done: true })
      .then(setDoneTasks)
      .catch((error: unknown) => toast.error(error instanceof Error ? error.message : "Failed to load done tasks"));
  }, []);

  // Reload Done when it is opened and whenever this client completes or
  // reopens a task.
  useEffect(() => {
    if (doneOpen) loadDone();
  }, [doneOpen, recentlyDone, tasks.length, loadDone]);

  const columns = useMemo(
    () => buildBoardColumns(tasks, doneTasks.filter((done) => !tasks.some((task) => task.id === done.id))),
    [tasks, doneTasks]
  );
  const byId = useMemo(() => {
    const map = new Map<string, TaskView>();
    for (const column of BOARD_COLUMNS) for (const task of columns[column]) map.set(task.id, task);
    return map;
  }, [columns]);

  // Navigation only covers cards that are on screen.
  const visibleColumns = useMemo<BoardColumns>(
    () => ({ ...columns, done: doneOpen ? columns.done.slice(0, doneVisible) : [] }),
    [columns, doneOpen, doneVisible]
  );
  const selectedTask = selectedBoardTask(visibleColumns, selection);

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target as HTMLElement;
    if (target.closest("input,textarea,select,[contenteditable='true']")) return;
    const direction = boardKeyDirection(event.key);
    if (direction) {
      event.preventDefault();
      setSelection((current) => moveBoardSelection(visibleColumns, current, direction));
    } else if (event.key === "Enter" && selectedTask) {
      event.preventDefault();
      onOpenTask(selectedTask);
    } else if (event.key === "d" && selectedTask && selectedTask.status !== "done") {
      event.preventDefault();
      onMarkDone(selectedTask);
    }
  };

  useEffect(() => {
    if (!selectedTask) return;
    boardRef.current
      ?.querySelector(`[data-task-id="${selectedTask.id}"]`)
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [selectedTask]);

  const drop = (column: TaskStatus, taskId: string) => {
    setDropTarget(null);
    const task = byId.get(taskId);
    if (!task) return;
    const action = boardDropAction(task, column);
    if (action === "done") onMarkDone(task);
    else if (action === "reopen") onReopen(task);
  };

  return (
    <div
      ref={boardRef}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      className="flex min-h-0 flex-1 flex-col outline-none"
      data-testid="task-board"
    >
      <div className="flex h-12 shrink-0 items-center justify-between border-b border-border px-4">
        <h1 className="text-sm font-medium">Task Board</h1>
        <Button size="sm" onClick={onNewTask}>
          <Plus className="mr-1 h-3.5 w-3.5" /> New task
        </Button>
      </div>
      <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto p-4">
        {BOARD_COLUMNS.map((column) => {
          const isDone = column === "done";
          const cards = isDone ? columns.done.slice(0, doneVisible) : columns[column];
          return (
            <section
              key={column}
              data-testid={`task-board-column-${column}`}
              onDragOver={(event) => {
                const taskId = draggedTaskId(event);
                const task = taskId ? byId.get(taskId) : undefined;
                // Only allowed drops get a drop effect; others show "not allowed".
                if (!task || !boardDropAction(task, column)) return;
                event.preventDefault();
                setDropTarget(column);
              }}
              onDragLeave={() => setDropTarget((current) => (current === column ? null : current))}
              onDrop={(event) => {
                event.preventDefault();
                const taskId = draggedTaskId(event);
                if (taskId) drop(column, taskId);
              }}
              className={cn(
                "flex w-72 shrink-0 flex-col rounded-lg border border-border bg-sidebar/50",
                dropTarget === column && "border-blue-500 bg-blue-500/5",
              )}
            >
              <header className="flex items-center justify-between px-3 py-2">
                {isDone ? (
                  <button type="button" onClick={() => setDoneOpen((value) => !value)} className="flex items-center gap-1 text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    {doneOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                    {TASK_STATUS_LABELS.done}
                    {doneOpen ? <span className="text-muted-foreground/70">{columns.done.length}</span> : null}
                  </button>
                ) : (
                  <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    {TASK_STATUS_LABELS[column]} <span className="text-muted-foreground/70">{cards.length}</span>
                  </span>
                )}
              </header>
              <div className="flex min-h-16 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
                {isDone && !doneOpen ? (
                  <p className="px-1 text-xs text-muted-foreground">Drop a card here to mark it done.</p>
                ) : (
                  cards.map((task) => (
                    <TaskCard
                      key={task.id}
                      task={task}
                      selected={task.id === selectedTask?.id}
                      onOpen={() => onOpenTask(task)}
                      onMarkDone={() => onMarkDone(task)}
                      onOpenPullRequest={() => onOpenPullRequest(task)}
                    />
                  ))
                )}
                {isDone && doneOpen && columns.done.length > doneVisible ? (
                  <Button size="sm" variant="ghost" onClick={() => setDoneVisible((count) => count + DONE_PAGE_SIZE)}>
                    Show more
                  </Button>
                ) : null}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}

// Browsers hide `getData` during dragover, so the dragged id is also kept here.
let dragging: string | null = null;

function draggedTaskId(event: React.DragEvent): string | null {
  if (!event.dataTransfer.types.includes(DRAG_MIME)) return null;
  return event.dataTransfer.getData(DRAG_MIME) || dragging;
}

export function TaskCard({
  task,
  selected = false,
  onOpen,
  onMarkDone,
  onOpenPullRequest,
}: {
  task: TaskView;
  selected?: boolean;
  onOpen: () => void;
  onMarkDone: () => void;
  onOpenPullRequest: () => void;
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      draggable
      data-task-id={task.id}
      onDragStart={(event) => {
        dragging = task.id;
        event.dataTransfer.setData(DRAG_MIME, task.id);
        event.dataTransfer.effectAllowed = "move";
      }}
      onDragEnd={() => {
        dragging = null;
      }}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key !== "Enter") return;
        // The board's own Enter handler would open the keyboard selection.
        event.stopPropagation();
        onOpen();
      }}
      className={cn(
        "group/task flex cursor-pointer flex-col gap-1.5 rounded-md border border-border bg-background p-2.5 text-left text-sm shadow-sm transition-colors hover:border-foreground/20",
        selected && "ring-2 ring-blue-500",
      )}
    >
      <div className="flex items-start gap-2">
        <SessionProviderIcon provider={task.provider} className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 break-words font-medium leading-snug">{task.title}</span>
        <TaskIndicator task={task} />
      </div>
      <div className="flex min-w-0 items-center gap-2 text-[11px] text-muted-foreground">
        <span className="min-w-0 flex-1 truncate">{task.projectName} · {task.worktreeName}</span>
        {task.pr ? (
          <PullRequestBadge nested number={task.pr.number} state={task.pr.state} onClick={onOpenPullRequest} className="text-[11px]" />
        ) : null}
        <span className="shrink-0" title={task.latestActivityAt}>{formatRelativeTime(task.latestActivityAt)}</span>
      </div>
      {task.prSuggestion ? (
        <div className="flex items-center justify-between gap-2 rounded bg-blue-500/10 px-2 py-1 text-[11px]">
          <span>PR {task.prSuggestion} — mark Done?</span>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onMarkDone();
            }}
            className="font-medium text-blue-600 hover:underline dark:text-blue-300"
          >
            Mark Done
          </button>
        </div>
      ) : null}
    </div>
  );
}
