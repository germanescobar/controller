import type { VoiceTaskState } from "../../../shared/voice";

export interface VoiceUpdate extends NonNullable<VoiceTaskState["event"]> {
  taskId: string;
  project: string;
  title: string;
  pr?: string;
}

function updateFor({ id, project, title, pr, event }: VoiceTaskState): VoiceUpdate | undefined {
  if (event) return { taskId: id, project, title, pr, ...event, id: `${id}:event:${event.id}` };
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
      if ((this.initialized || update.transient) && !this.seen.has(update.id)) this.pending.push(update);
      this.seen.add(update.id);
    }
    this.initialized = true;
  }

  next(): VoiceUpdate[] {
    // Play each coordinator reply on its own, without blending in task records.
    const batch = this.pending.slice(0, 3);
    const index = batch.findIndex(update => update.origin === "proactive");
    return index < 0 ? batch : batch.slice(0, index || 1);
  }

  delivered(updates: VoiceUpdate[]) {
    const ids = new Set(updates.map((update) => update.id));
    this.pending = this.pending.filter((update) => !ids.has(update.id));
  }
}
