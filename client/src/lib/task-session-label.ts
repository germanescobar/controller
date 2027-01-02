import type { TaskView } from "../api.ts";

// Number follow-ups consistently in the tab strip and Task panel, even when hidden.
export function taskSessionLabels(task: TaskView) {
  const main = task.primarySessionId ?? task.sessions[0]?.id;
  const labels = new Map<string, string>();
  let number = 1;
  for (const session of task.sessions) {
    if (session.id === main) continue;
    number++;
    const title = session.title?.trim();
    labels.set(session.id, !title || title === `${task.title} (follow-up)` ? `Session ${number}` : title);
  }
  return labels;
}
