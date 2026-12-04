import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  createTask,
  fetchAgentProviders,
  type AgentProviderInfo,
  type Project,
  type TaskView,
} from "../api.ts";

/*
 * New task (design §6): pick a project, enter a title and description,
 * choose an agent. Creates the worktree, the task, and its primary session;
 * worktree setup output streams into the dialog while it runs.
 */

interface NewTaskDialogProps {
  open: boolean;
  projects: Project[];
  defaultProjectId?: string;
  onOpenChange: (open: boolean) => void;
  onCreated: (task: TaskView) => void;
}

const fieldClass =
  "w-full rounded-md border border-border bg-transparent px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring";

export function NewTaskDialog({ open, projects, defaultProjectId, onOpenChange, onCreated }: NewTaskDialogProps) {
  const [projectId, setProjectId] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [provider, setProvider] = useState("");
  const [providers, setProviders] = useState<AgentProviderInfo[]>([]);
  const [creating, setCreating] = useState(false);
  const [log, setLog] = useState<string[]>([]);

  useEffect(() => {
    if (!open) return;
    setProjectId(defaultProjectId ?? projects[0]?.id ?? "");
    setTitle("");
    setDescription("");
    setLog([]);
    fetchAgentProviders()
      .then((list) => {
        setProviders(list);
        setProvider((current) => current || list[0]?.id || "");
      })
      .catch((error: unknown) => toast.error(error instanceof Error ? error.message : "Failed to load agents"));
  }, [open, defaultProjectId, projects]);

  const canSubmit = Boolean(projectId && title.trim() && description.trim()) && !creating;

  const submit = async () => {
    if (!canSubmit) return;
    setCreating(true);
    setLog([]);
    try {
      const { task } = await createTask(
        { projectId, title: title.trim(), description, ...(provider ? { provider } : {}) },
        (event) => {
          if (event.type === "log") setLog((lines) => [...lines.slice(-200), event.text]);
        },
      );
      onCreated(task);
      onOpenChange(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to create the task");
    } finally {
      setCreating(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!creating) onOpenChange(next); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>New task</DialogTitle>
          <DialogDescription>Creates a worktree and starts the task's agent with this description.</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            Project
            <select value={projectId} onChange={(event) => setProjectId(event.target.value)} className={fieldClass} disabled={creating}>
              {projects.map((project) => (
                <option key={project.id} value={project.id}>{project.name}</option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            Title
            <input autoFocus value={title} onChange={(event) => setTitle(event.target.value)} className={fieldClass} disabled={creating} placeholder="Short summary" />
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            Description
            <textarea
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              rows={8}
              className={fieldClass}
              disabled={creating}
              placeholder="Everything the agent needs to do the work (Markdown)"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            Agent
            <select value={provider} onChange={(event) => setProvider(event.target.value)} className={fieldClass} disabled={creating}>
              {providers.map((option) => (
                <option key={option.id} value={option.id}>{option.name}</option>
              ))}
            </select>
          </label>
          {log.length > 0 ? (
            <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap rounded-md bg-muted p-2 font-mono text-[11px] text-muted-foreground">
              {log.join("")}
            </pre>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={creating} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {creating ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : null}
              {creating ? "Creating…" : "Create task"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
