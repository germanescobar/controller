import { enqueueSessionMessage, type QueuedMessageInput } from "../api";
import { getCoordinatorReply, stopCoordinatorReply } from "./voice-data";

export interface CallTarget {
  projectId: string;
  project: string;
  sessionId: string;
  settings: Pick<QueuedMessageInput, "provider" | "model" | "reasoningEffort" | "serviceTier">;
}

type Answer = { submissionId: string; request: string; text: string; clipped: boolean };
type Listener = { changed(): void; failed(error: Error): void };

async function retry<T>(operation: () => Promise<T>) {
  try { return await operation(); }
  catch { return operation(); }
}

// Lives for one call, across peer replacements. Serialize writes in conversation
// order, but never hold up a second submission waiting for the first answer.
export class CoordinatorCall {
  private writes = Promise.resolve();
  private seen = new Set<string>();
  private pending = new Map<string, "Queued" | "Working…" | "Finishing…">();
  private order: string[] = [];
  private answers = new Map<string, Answer>();
  private abort = new AbortController();
  listener?: Listener;
  get status() {
    const statuses = [...this.pending.values()];
    if (statuses.includes("Working…")) return "Working…";
    if (statuses.includes("Finishing…")) return "Finishing…";
    if (this.pending.size) return "Queued";
  }

  constructor(readonly target: CallTarget) {}

  get answer() { return this.answers.get(this.order[0]); }

  private refresh() {
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("coordinator-transcript", { detail: this.target.sessionId }));
  }

  private write(operation: () => Promise<void>) {
    this.writes = this.writes.then(operation).catch(() => {
      this.listener?.failed(new Error("Couldn’t verify the call transcript. Check the conversation before retrying."));
    });
  }

  submit(itemId: string, text: string) {
    if (this.abort.signal.aborted || !text.trim() || this.seen.has(itemId)) return;
    this.seen.add(itemId);
    const submissionId = "voice-" + crypto.randomUUID();
    const { projectId, sessionId, settings } = this.target;
    this.write(async () => {
      const { token } = await retry(() => enqueueSessionMessage(projectId, sessionId, {
        ...settings, text, visibleText: text, mode: "default", attachmentIds: [],
        origin: "user", voice: true, submissionId,
      }));
      this.refresh();
      if (!token) throw new Error("Lost reply subscription");
      this.pending.set(submissionId, "Queued");
      this.listener?.changed();
      this.order.push(submissionId);
      void this.poll(submissionId, text, token);
    });
  }

  private async poll(submissionId: string, request: string, token: string) {
    const { signal } = this.abort;
    try {
      while (!signal.aborted) {
        const result = await retry(() => getCoordinatorReply(token, AbortSignal.any([signal, AbortSignal.timeout(5000)])));
        if (signal.aborted) return;
        if (result.status === "error") throw new Error(result.error);
        if (result.status === "answered") {
          this.answers.set(submissionId, { submissionId, request, text: result.text, clipped: result.clipped });
          this.refresh();
          return;
        }
        const status = result.running ? "Working…" : result.finishing ? "Finishing…" : "Queued";
        if (this.pending.get(submissionId) !== status) {
          this.pending.set(submissionId, status);
          this.listener?.changed();
        }
        await new Promise(resolve => setTimeout(resolve, 800));
      }
    } catch {
      if (!signal.aborted) this.listener?.failed(new Error("Couldn’t retrieve the reply. Check the coordinator conversation."));
    } finally {
      this.pending.delete(submissionId);
      if (!this.answers.has(submissionId)) this.order = this.order.filter(id => id !== submissionId);
      stopCoordinatorReply(token);
      this.listener?.changed();
    }
  }

  consumed() { this.answers.delete(this.order.shift()!); }

  record(wording: string | Promise<string>, submissionId?: string, partial = false) {
    const { projectId, sessionId } = this.target;
    this.write(async () => {
      const text = await wording;
      if (!text) throw new Error("Missing playback transcript");
      const body = JSON.stringify({
        id: "play-" + crypto.randomUUID(), kind: submissionId ? "reply" : "announcement", submissionId, text, partial,
      });
      await retry(async () => {
        const res = await fetch(`/api/projects/${projectId}/sessions/${sessionId}/playback`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body,
          signal: AbortSignal.timeout(5000), keepalive: true,
        });
        if (!res.ok) throw new Error("Playback not saved");
      });
      this.refresh();
    });
  }

  end() {
    this.listener = undefined;
    this.abort.abort();
  }
}
