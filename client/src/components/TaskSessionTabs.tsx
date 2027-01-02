import { useEffect, useRef, useState } from "react";
import { Plus, X } from "lucide-react";
import type { TaskView } from "../api.ts";
import { taskSessionLabels } from "../lib/task-session-label.ts";

interface Props {
  task: TaskView;
  sessionId: string;
  onSelect: (id: string) => void;
  onCreate: () => Promise<void>;
}

function readHidden(key: string): string[] {
  try {
    const ids = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(ids) ? ids.filter(id => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function writeHidden(key: string, ids: string[]) {
  try {
    if (ids.length) localStorage.setItem(key, JSON.stringify(ids));
    else localStorage.removeItem(key);
  } catch {
    // Storage may be unavailable. Keep the current strip usable.
  }
}

const iconButton = "grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50";

// Mounted with key={task.id}. Navigation (including a deep link) is the
// source of truth for selection, even when the target was previously hidden.
export function TaskSessionTabs({ task, sessionId, onSelect, onCreate }: Props) {
  const key = `task:hidden-sessions:${task.id}`;
  const [hidden, setHidden] = useState(() => readHidden(key));
  const [creating, setCreating] = useState(false);
  const selected = useRef<HTMLDivElement>(null);
  const main = task.primarySessionId ?? task.sessions[0]?.id ?? sessionId;
  const tabs = [main, ...task.sessions.map(s => s.id).filter(id => id !== main)];
  if (!tabs.includes(sessionId)) tabs.push(sessionId);
  const labels = taskSessionLabels(task);
  const sessions = new Map(task.sessions.map(s => [s.id, s]));

  useEffect(() => {
    if (hidden.includes(sessionId) || hidden.includes(main)) {
      const next = hidden.filter(id => id !== sessionId && id !== main);
      writeHidden(key, next);
      setHidden(next);
    }
  }, [key, hidden, sessionId, main]);

  useEffect(() => {
    selected.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [sessionId, tabs.length, hidden]);

  return (
    <nav aria-label="Task sessions" className="flex min-w-0 shrink-0 items-center gap-1 border-b px-2 text-xs">
      <div className="flex min-w-0 overflow-x-auto [scrollbar-width:none]">
        {tabs.map(id => {
          const active = id === sessionId;
          if (!active && id !== main && hidden.includes(id)) return null;
          const name = id === main ? "Main" : labels.get(id) ?? `Session ${tabs.length}`;
          return (
            <div key={id} ref={active ? selected : null}
              className={`flex shrink-0 items-center border-b-2 ${active ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"}`}>
              <button type="button" aria-current={active ? "page" : undefined}
                title={sessions.get(id)?.title || name} onClick={() => onSelect(id)}
                className="flex h-9 items-center gap-1.5 px-2 font-medium focus-visible:outline-offset-[-2px]">
                {sessions.get(id)?.state === "running" && <span aria-label="Running" className="size-1.5 rounded-full bg-emerald-500" />}
                <span className="max-w-36 truncate">{name}</span>
              </button>
              {id !== main && (
                <button type="button" aria-label={`Hide ${name}`} title="Hide tab · Reopen from Task → Sessions" className={iconButton}
                  onClick={() => {
                    // Looking up Main on a completed task can unmount this strip immediately.
                    const next = [...hidden, id];
                    writeHidden(key, next);
                    setHidden(next);
                    if (active) onSelect(main);
                  }}>
                  <X className="size-3.5" />
                </button>
              )}
            </div>
          );
        })}
      </div>
      {task.worktreePresence === "active" && (
        <button type="button" className={iconButton} disabled={creating}
          aria-label="New session on this task" title="New session on this task"
          onClick={async () => {
            setCreating(true);
            try { await onCreate(); } finally { setCreating(false); }
          }}>
          <Plus className="size-4" />
        </button>
      )}
    </nav>
  );
}
