import type { VoiceTaskState } from "../../../shared/voice";

export interface VoiceUpdate extends NonNullable<VoiceTaskState["event"]> {
  taskId: string;
  project: string;
  title: string;
  pr?: string;
}

function readyId(taskId: string, attempt: string) {
  return `${taskId}:ready:${attempt}`;
}

function updateFor(task: VoiceTaskState): VoiceUpdate | undefined {
  const base = { taskId: task.id, project: task.project, title: task.title, pr: task.pr };
  if (task.event) return { ...base, ...task.event, id: `${task.id}:event:${task.event.id}` };
  if (task.ready) return { ...base, id: readyId(task.id, task.ready), status: "verified ready for review" };
}

export class VoiceUpdates {
  private seen = new Set<string>();
  private pending: VoiceUpdate[] = [];
  private initialized = false;
  private transient = new Set<string>();

  observe(tasks: VoiceTaskState[]) {
    const current = tasks.flatMap((task) => updateFor(task) ?? []);
    const transient = new Set(current.filter((update) => update.transient).map((update) => update.id));
    this.pending = this.pending.filter((update) => !update.transient || transient.has(update.id));
    for (const id of this.transient) if (!transient.has(id)) this.seen.delete(id);
    this.transient = transient;
    for (const update of current) {
      // Reserve the ready receipt when queuing the first completion. Interrupted
      // audio retries that same pending item. Historical turns reserve nothing.
      const receipt = update.completionAttempt ? readyId(update.taskId, update.completionAttempt) : update.id;
      if ((this.initialized || update.transient) && !this.seen.has(update.id) && !this.seen.has(receipt)) {
        this.pending.push(update);
        this.seen.add(receipt);
      }
      this.seen.add(update.id);
    }
    this.initialized = true;
  }

  next(): VoiceUpdate[] {
    return this.pending.slice(0, 3);
  }

  delivered(updates: VoiceUpdate[]) {
    const ids = new Set(updates.map((update) => update.id));
    this.pending = this.pending.filter((update) => !ids.has(update.id));
  }
}
