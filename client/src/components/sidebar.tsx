import { useState, type ReactNode } from "react";
import { ChartColumn, MessageSquare, FolderPlus, Settings, Trash2, Pencil, Loader2, HelpCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { DOCS_URL } from "@/lib/links";
import { deleteProject, type Project, type TaskView } from "../api.ts";
import { SessionProviderIcon } from "./provider-icon";
import { RunningIndicator, TaskQueue } from "./task-queue";
import { toast } from "sonner";
import { Button } from "./ui/button";
import { ScrollArea } from "./ui/scroll-area";
import { Separator } from "./ui/separator";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter, DialogClose } from "./ui/dialog";

interface SidebarProps {
  projects: Project[];
  activeProjectId: string | null;
  activeSessionId?: string;
  onNewProject: () => void;
  onEditProject: (projectId: string) => void;
  onProjectsChanged: () => void;
  onUsage: () => void;
  onSettings: () => void;
  /** Confirm before deleting the active editor's project or worktree. */
  onBeforeRemove?: (target: { projectId: string; worktreeId?: string }) => boolean;
  /* Active tasks for the queue (design §4). */
  tasks: TaskView[];
  callAction: ReactNode;
  boardOpen: boolean;
  onOpenBoard: () => void;
  onOpenTask: (task: TaskView) => void;
  onMarkTaskDone: (task: TaskView) => void;
  onOpenTaskPullRequest: (task: TaskView) => void;
  /* Open (creating on first use) the project's coordinator session. */
  onOpenCoordinator: (projectId: string) => void;

}

export function Sidebar({ projects, activeProjectId, activeSessionId, onNewProject, onEditProject, onProjectsChanged, onUsage, onSettings, onBeforeRemove, tasks, callAction, boardOpen, onOpenBoard, onOpenTask, onMarkTaskDone, onOpenTaskPullRequest, onOpenCoordinator }: SidebarProps) {
  const [confirmDeleteProjectId, setConfirmDeleteProjectId] = useState<string | null>(null);
  const [deletingProject, setDeletingProject] = useState(false);
  const confirmDeleteProject = async () => {
    if (!confirmDeleteProjectId || deletingProject) return;
    if (onBeforeRemove?.({ projectId: confirmDeleteProjectId }) === false) return;
    setDeletingProject(true);
    try {
      await deleteProject(confirmDeleteProjectId);
      setConfirmDeleteProjectId(null);
      onProjectsChanged();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to delete project");
    } finally {
      setDeletingProject(false);
    }
  };
  return (
    <aside className="flex h-full flex-col border-r border-border bg-sidebar" style={{ width: "100%" }}>
      <ScrollArea className="flex-1 overflow-hidden px-3">
        <TaskQueue
          tasks={tasks}
          callAction={callAction}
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
          {projects.length === 0 ? (
            <span className="px-3 py-2 text-xs text-muted-foreground">
              No projects yet
            </span>
          ) : (
            projects.map((project) => (
              <div key={project.id}>
                <div className="group flex items-center">
                  <button
                    data-testid={`project-coordinator-${project.id}`}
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
                    {project.coordinatorProvider ? (
                      <SessionProviderIcon provider={project.coordinatorProvider} className="h-4 w-4 shrink-0 text-muted-foreground" />
                    ) : (
                      <MessageSquare aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
                    )}
                    <span className="truncate">{project.name}</span>
                    {project.coordinatorRunning && <RunningIndicator />}
                    {project.coordinatorUnread && (
                      <span className="h-2 w-2 shrink-0 rounded-full bg-blue-500" aria-label="Unread coordinator messages" />
                    )}
                  </button>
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


              </div>
            ))
          )}
        </div>
      </ScrollArea>

      <Separator />
      <button
        onClick={onUsage}
        className="mx-3 mt-3 flex items-center gap-3 rounded-md px-3 py-2 text-sm text-sidebar-foreground hover:bg-sidebar-accent"
      >
        <ChartColumn className="h-4 w-4" />
        Session Usage
      </button>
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
                {projects.find((p) => p.id === confirmDeleteProjectId)?.name}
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

    </aside>
  );
}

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
