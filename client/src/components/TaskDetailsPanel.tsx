import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useEffect, useState } from "react";
import { CheckCircle2, ExternalLink, GitBranch, Plus, RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { SessionProviderIcon } from "@/components/provider-icon";
import { PullRequestBadge } from "@/components/PullRequestBadge";
import { fetchTaskComments, postTaskComment, fetchTask, updateTask, type TaskView } from "../api.ts";
import { useTasks } from "../lib/useTasks.tsx";
import { TASK_STATUS_LABELS, type SessionActivityState } from "../../../shared/tasks.ts";

/*
 * Task details panel (design §5), shown as the "Task" tab of the session's
 * right panel when the open session belongs to a task: editable title and
 * description, status with Done/Reopen and the PR suggestion, location and
 * PR, the task's sessions, and links to its creator and child tasks.
 */

interface TaskDetailsPanelProps {
  task: TaskView;
  activeSessionId?: string;
  onTaskChange: (task: TaskView) => void;
  onDone: () => void;
  onReopen: () => void;
  onOpenSession: (target: { projectId: string; worktreeId: string; sessionId: string }) => void;
  onNewSession: () => void;
}

export function TaskDetailsPanel({
  task,
  activeSessionId,
  onTaskChange,
  onDone,
  onReopen,
  onOpenSession,
  onNewSession,
}: TaskDetailsPanelProps) {
  const save = async (patch: { title?: string; description?: string }) => {
    try {
      onTaskChange(await updateTask(task.id, patch));
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to update the task");
      return false;
    }
  };
  const prUrl = task.prUrl ?? task.pr?.url;
  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto p-4 text-sm" data-testid="task-details-panel">
      <EditableTitle value={task.title} onSave={(title) => save({ title })} />

      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge task={task} />
        {task.status === "done" ? (
          <Button size="sm" variant="outline" onClick={onReopen}>
            <RotateCcw className="mr-1 h-3.5 w-3.5" /> Reopen
          </Button>
        ) : (
          <Button size="sm" variant="outline" onClick={onDone}>
            <CheckCircle2 className="mr-1 h-3.5 w-3.5" /> Done
          </Button>
        )}
      </div>
      {task.prSuggestion ? (
        <div className="flex items-center justify-between gap-2 rounded-md border border-blue-500/30 bg-blue-500/10 px-3 py-2 text-xs">
          <span>PR {task.prSuggestion} — mark Done?</span>
          <Button size="sm" variant="ghost" onClick={onDone}>Mark Done</Button>
        </div>
      ) : null}

      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        <dt className="text-muted-foreground">Project</dt>
        <dd className="truncate">{task.projectName}</dd>
        <dt className="text-muted-foreground">Worktree</dt>
        <dd className="truncate">
          {task.worktreeName}
          {task.worktreePresence === "removed" ? <span className="text-muted-foreground"> (removed)</span> : null}
        </dd>
        {task.branch ? (
          <>
            <dt className="text-muted-foreground">Branch</dt>
            <dd className="flex min-w-0 items-center gap-1 truncate font-mono">
              <GitBranch className="h-3 w-3 shrink-0" /> {task.branch}
            </dd>
          </>
        ) : null}
        {prUrl ? (
          <>
            <dt className="text-muted-foreground">PR</dt>
            <dd className="flex min-w-0 items-center gap-1">
              {task.pr ? (
                <PullRequestBadge
                  number={task.pr.number}
                  state={task.pr.state}
                  onClick={() => window.open(prUrl, "_blank", "noreferrer")}
                />
              ) : null}
              <a href={prUrl} target="_blank" rel="noreferrer" className="inline-flex min-w-0 items-center gap-1 truncate text-blue-600 hover:underline dark:text-blue-300">
                <span className="truncate">{prUrl}</span>
                <ExternalLink className="h-3 w-3 shrink-0" />
              </a>
            </dd>
          </>
        ) : null}
      </dl>

      <EditableDescription value={task.description} onSave={(description) => save({ description })} />

      <section className="flex flex-col gap-1">
        <h3 className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Sessions</h3>
        {task.sessions.map((session) => (
          <button
            key={session.id}
            type="button"
            onClick={() => onOpenSession({ projectId: task.projectId, worktreeId: task.worktreeId, sessionId: session.id })}
            className={cn(
              "flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent",
              session.id === activeSessionId && "bg-accent",
            )}
          >
            <SessionProviderIcon provider={session.provider} className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate">
              {session.title || "Untitled conversation"}
              {session.id === task.primarySessionId ? <span className="text-muted-foreground"> · primary</span> : null}
            </span>
            <SessionStateLabel state={session.state} />
          </button>
        ))}
        {task.worktreePresence === "active" ? (
          <Button size="sm" variant="ghost" className="justify-start" onClick={onNewSession}>
            <Plus className="mr-1 h-3.5 w-3.5" /> New session on this task
          </Button>
        ) : null}
      </section>

      <TaskComments key={task.id} task={task} />
      <RelatedTasks task={task} onOpenSession={onOpenSession} />
    </div>
  );
}

function StatusBadge({ task }: { task: TaskView }) {
  const tone: Record<TaskView["status"], string> = {
    needs_attention: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
    running: "bg-blue-500/15 text-blue-700 dark:text-blue-300",
    in_review: "bg-violet-500/15 text-violet-700 dark:text-violet-300",
    done: "bg-muted text-muted-foreground",
  };
  return (
    <span className={cn("rounded px-2 py-0.5 text-xs font-medium", tone[task.status])}>
      {TASK_STATUS_LABELS[task.status]}
      {task.unseen && task.status !== "done" ? " · new" : ""}
    </span>
  );
}

function SessionStateLabel({ state }: { state: SessionActivityState }) {
  if (state === "idle") return null;
  return (
    <span className={cn("shrink-0 text-[10px]", state === "running" ? "text-blue-500" : "text-amber-500")}>
      {state === "running" ? "running" : "needs you"}
    </span>
  );
}

function EditableTitle({ value, onSave }: { value: string; onSave: (value: string) => Promise<boolean> }) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = async () => {
    if (draft === null) return;
    const next = draft.trim();
    if (!next || next === value) {
      setDraft(null);
      return;
    }
    if (await onSave(next)) setDraft(null);
  };
  if (draft === null) {
    return (
      <button
        type="button"
        onClick={() => setDraft(value)}
        className="rounded text-left text-base font-semibold hover:bg-accent/50"
        title="Edit title"
      >
        {value}
      </button>
    );
  }
  return (
    <input
      autoFocus
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => void commit()}
      onKeyDown={(event) => {
        if (event.key === "Enter") void commit();
        if (event.key === "Escape") setDraft(null);
      }}
      aria-label="Task title"
      className="w-full rounded-md border border-border bg-transparent px-2 py-1 text-base font-semibold outline-none focus:ring-1 focus:ring-ring"
    />
  );
}

function EditableDescription({ value, onSave }: { value: string; onSave: (value: string) => Promise<boolean> }) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <section className="flex flex-col gap-1">
      <div className="flex items-center justify-between">
        <h3 className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Description</h3>
        {draft === null ? (
          <button type="button" onClick={() => setDraft(value)} className="text-xs text-muted-foreground hover:text-foreground">
            Edit
          </button>
        ) : null}
      </div>
      {draft === null ? (
        <p className="whitespace-pre-wrap break-words text-xs leading-relaxed">{value || "No description."}</p>
      ) : (
        <>
          <textarea
            autoFocus
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            rows={10}
            aria-label="Task description"
            className="w-full rounded-md border border-border bg-transparent px-2 py-1 font-mono text-xs outline-none focus:ring-1 focus:ring-ring"
          />
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setDraft(null)}>Cancel</Button>
            <Button
              size="sm"
              onClick={() => {
                void onSave(draft).then((saved) => {
                  if (saved) setDraft(null);
                });
              }}
            >
              Save
            </Button>
          </div>
        </>
      )}
    </section>
  );
}

/* Creator (coordinator or parent task) and child tasks. */
function RelatedTasks({
  task,
  onOpenSession,
}: {
  task: TaskView;
  onOpenSession: TaskDetailsPanelProps["onOpenSession"];
}) {
  const parent = useTaskById(task.parentTaskId);
  const children = useTasksById(task.childTaskIds);
  const coordinatorSessionId = task.createdBy.kind === "coordinator" ? task.createdBy.sessionId : undefined;
  const scheduled = task.createdBy.kind === "schedule";
  if (!coordinatorSessionId && !scheduled && !task.parentTaskId && task.childTaskIds.length === 0) return null;
  const openTask = (related: TaskView) => {
    const sessionId = related.primarySessionId ?? related.sessionIds[0];
    if (sessionId) onOpenSession({ projectId: related.projectId, worktreeId: related.worktreeId, sessionId });
  };
  return (
    <section className="flex flex-col gap-1 text-xs">
      <h3 className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Related</h3>
      {coordinatorSessionId && task.mainWorktreeId ? (
        <RelatedLink
          label="Created by"
          title="Coordinator"
          onClick={() => onOpenSession({ projectId: task.projectId, worktreeId: task.mainWorktreeId!, sessionId: coordinatorSessionId })}
        />
      ) : null}
      {scheduled ? (
        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 text-muted-foreground">Created by</span>
          <span className="min-w-0 truncate">Scheduled run</span>
        </div>
      ) : null}
      {parent ? <RelatedLink label="Parent task" title={parent.title} onClick={() => openTask(parent)} /> : null}
      {children.map((child) => (
        <RelatedLink key={child.id} label="Child task" title={child.title} onClick={() => openTask(child)} />
      ))}
    </section>
  );
}

function RelatedLink({ label, title, onClick }: { label: string; title: string; onClick: () => void }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <button type="button" onClick={onClick} className="min-w-0 truncate text-blue-600 hover:underline dark:text-blue-300">
        {title}
      </button>
    </div>
  );
}

function useTaskById(taskId: string | undefined): TaskView | undefined {
  return useTasksById(taskId ? [taskId] : [])[0];
}

/* Related tasks from the store, fetching any (e.g. Done ones) it lacks. */
function useTasksById(taskIds: string[]): TaskView[] {
  const { tasks } = useTasks();
  const [fetched, setFetched] = useState<Map<string, TaskView>>(() => new Map());
  const key = taskIds.join(",");
  const missing = taskIds.filter((id) => !tasks.some((task) => task.id === id) && !fetched.has(id));
  const missingKey = missing.join(",");
  useEffect(() => {
    if (!missingKey) return;
    let cancelled = false;
    Promise.all(missingKey.split(",").map((id) => fetchTask(id).catch(() => null))).then((results) => {
      if (cancelled) return;
      setFetched((current) => {
        const next = new Map(current);
        for (const result of results) if (result) next.set(result.id, result);
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [missingKey]);
  return key
    ? taskIds
        .map((id) => tasks.find((task) => task.id === id) ?? fetched.get(id))
        .filter((task): task is TaskView => Boolean(task))
    : [];
}

function TaskComments({ task }: { task: TaskView }) {
  const [comments, setComments] = useState<import("../../../shared/tasks.ts").TaskComment[]>([]);
  const [draft, setDraft] = useState("");
  const [posting, setPosting] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    const load = () => fetchTaskComments(task.id).then((items) => {
      if (!cancelled) { setComments(items); setError(""); }
    }).catch((error: Error) => { if (!cancelled) setError(error.message); });
    void load();
    const timer = setInterval(() => void load(), 5000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [task.id]);
  return <section className="flex flex-col gap-2">
    <h3>Comments</h3>
    {comments.length === 0 && <p className="text-xs text-muted-foreground">No comments yet.</p>}
    {comments.map((comment) => <article key={comment.id} className="rounded border p-2 text-xs">
      <p className="text-muted-foreground">{comment.sessionId
        ? task.sessions.find((session) => session.id === comment.sessionId)?.title || comment.sessionId
        : "User"} · {new Date(comment.createdAt).toLocaleString()}</p>
      <div className="break-words"><ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: ({ children, href }) => <a href={href} target="_blank" rel="noreferrer" className="text-blue-600 underline">{children}</a> }}>{comment.body}</ReactMarkdown></div>
    </article>)}
    {error && <p role="alert">{error}</p>}
    <textarea aria-label="Task comment" maxLength={20000} value={draft} onChange={(event) => setDraft(event.target.value)} className="rounded border bg-transparent p-2" />
    <Button disabled={posting || !draft.trim()} onClick={async () => {
      setPosting(true);
      try {
        await postTaskComment(task.id, draft);
        setDraft("");
        setComments(await fetchTaskComments(task.id));
      } catch (error) { setError(error instanceof Error ? error.message : "Failed to post comment"); }
      finally { setPosting(false); }
    }}>Add comment</Button>
  </section>;
}
