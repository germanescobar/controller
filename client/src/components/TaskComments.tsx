import { useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Button } from "@/components/ui/button";
import { fetchTaskComments, postTaskComment, type TaskView } from "../api.ts";

export function TaskComments({ task }: { task: TaskView }) {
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
    {comments.map((comment) => <TaskCommentEntry key={comment.id} comment={comment} sessionTitle={task.sessions.find((session) => session.id === comment.sessionId)?.title} />)}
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

export function TaskCommentEntry({ comment, sessionTitle }: { comment: import("../../../shared/tasks.ts").TaskComment; sessionTitle?: string }) {
  const author = comment.sessionId
    ? sessionTitle || comment.sessionId
    : comment.authorKind === "user" ? "User" : "Unknown author";
  return <article className="rounded border p-2 text-xs">
    <p className="text-muted-foreground">{author} · <time dateTime={comment.createdAt}>{new Date(comment.createdAt).toLocaleString()}</time></p>
    <div className="break-words"><ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: ({ children, href }) => <a href={href} target="_blank" rel="noreferrer" className="text-blue-600 underline">{children}</a> }}>{comment.body}</ReactMarkdown></div>
  </article>;
}
