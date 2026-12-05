import { useEffect, useMemo, useRef, useState } from "react";
import { Compass, LayoutDashboard, Search } from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { SessionProviderIcon } from "@/components/provider-icon";
import { TaskIndicator } from "@/components/task-queue";
import { buildPaletteItems, rankPaletteItems, type PaletteItem } from "../lib/command-palette.ts";
import type { Project, TaskView } from "../api.ts";

/*
 * Cmd+K "Go to…" palette (design §8): fuzzy search over Task Board, project
 * coordinators and active tasks. ↑/↓ move, Enter opens, Esc closes.
 */

interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projects: Project[];
  tasks: TaskView[];
  onOpenCoordinator: (projectId: string) => void;
  onOpenBoard: () => void;
  boardShortcut?: string;
  onOpenTask: (task: TaskView) => void;
}

export function CommandPalette({ open, onOpenChange, projects, tasks, onOpenCoordinator, onOpenTask, onOpenBoard, boardShortcut }: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const items = useMemo(() => buildPaletteItems(projects, tasks), [projects, tasks]);
  const results = useMemo(() => rankPaletteItems(items, query), [items, query]);

  useEffect(() => {
    if (open) {
      setQuery("");
      setHighlight(0);
    }
  }, [open]);
  useEffect(() => setHighlight(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${highlight}"]`)?.scrollIntoView({ block: "nearest" });
  }, [highlight]);

  const choose = (item: PaletteItem | undefined) => {
    if (!item) return;
    onOpenChange(false);
    if (item.kind === "board") onOpenBoard();
    else if (item.kind === "coordinator") onOpenCoordinator(item.projectId);
    else onOpenTask(item.task);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false} className="top-[20%] translate-y-0 gap-0 p-0 sm:max-w-xl">
        <DialogTitle className="sr-only">Go to</DialogTitle>
        <div className="flex items-center gap-2 border-b border-border px-3">
          <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
          <input
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setHighlight((index) => Math.min(index + 1, results.length - 1));
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setHighlight((index) => Math.max(index - 1, 0));
              } else if (event.key === "Enter") {
                event.preventDefault();
                choose(results[highlight]);
              }
            }}
            placeholder="Go to Task Board, a coordinator or task…"
            aria-label="Go to Task Board, a coordinator or task"
            className="h-11 flex-1 bg-transparent text-sm outline-none"
          />
        </div>
        <div ref={listRef} className="max-h-80 overflow-y-auto p-1" role="listbox">
          {results.length === 0 ? (
            <p className="px-3 py-6 text-center text-xs text-muted-foreground">No matches</p>
          ) : (
            results.map((item, index) => (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={index === highlight}
                data-index={index}
                onMouseMove={() => setHighlight(index)}
                onClick={() => choose(item)}
                className={cn(
                  "flex w-full min-w-0 items-center gap-2 rounded-md px-3 py-2 text-left text-sm",
                  index === highlight ? "bg-accent text-accent-foreground" : "text-foreground",
                )}
              >
                {item.kind === "board" ? (
                  <LayoutDashboard className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                ) : item.kind === "coordinator" ? (
                  <Compass className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                ) : (
                  <SessionProviderIcon provider={item.task.provider} className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                )}
                <span className="min-w-0 flex-1 truncate">{item.label}</span>
                <span className="max-w-[45%] shrink-0 truncate text-xs text-muted-foreground">{item.kind === "board" && boardShortcut ? boardShortcut : item.detail}</span>
                {item.kind === "task" ? <TaskIndicator task={item.task} className="mt-0" /> : null}
              </button>
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
