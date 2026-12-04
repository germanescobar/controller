import { useEffect, useState } from "react";
import { Server } from "lucide-react";

/* Both locations poll the same worktree scope, including after renderer reload. */
export function ServerIndicator({ projectId, worktreeId }: { projectId: string; worktreeId: string }) {
  const [running, setRunning] = useState(false);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    setRunning(false);
    const poll = async () => {
      try {
        const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/server-status?worktreeId=${encodeURIComponent(worktreeId)}`);
        if (!response.ok) throw new Error(`Server status: ${response.status}`);
        const status: { running: boolean } = await response.json();
        if (active) setRunning(status.running === true);
      } catch {
        if (active) setRunning(false);
      } finally {
        if (active) timer = setTimeout(poll, 3000);
      }
    };
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [projectId, worktreeId]);
  return running ? (
    <span
      role="status"
      aria-label="Server running"
      title="Server running"
      className="inline-flex shrink-0 items-center text-emerald-500"
    >
      <Server aria-hidden="true" className="h-3.5 w-3.5" />
    </span>
  ) : null;
}
