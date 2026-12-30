import { randomUUID } from "node:crypto";
import type { AgentStreamEvent } from "./agents.js";
import type { CoordinatorReply } from "../../shared/voice.js";

// The queue ID identifies the dispatch. Only the confirming call gets the
// separate polling token. Neither replies nor subscriptions survive a restart.
const replyLimit = 16_000;
const subscriptions = new Map<string, Subscription>();
const byMessage = new Map<string, Subscription>();

class Subscription {
  readonly token = randomUUID();
  phase: "queued" | "selected" | "running" | "finishing" = "queued";
  result: CoordinatorReply = { status: "pending" };
  private timer = setTimeout(() => this.close(), 90_000).unref();

  constructor(readonly sessionId: string, readonly messageId: string, readonly submissionId?: string) {}

  read() {
    this.timer.refresh();
    if (this.submissionId && this.result.status === "pending") {
      if (this.phase === "running") return { ...this.result, running: true };
      if (this.phase === "finishing") return { ...this.result, finishing: true };
    }
    return this.result;
  }

  close() {
    clearTimeout(this.timer);
    subscriptions.delete(this.token);
    byMessage.delete(this.messageId);
  }
}

export function watchCoordinator(sessionId: string, messageId: string, submissionId?: string) {
  const entry = new Subscription(sessionId, messageId, submissionId);
  subscriptions.set(entry.token, entry);
  byMessage.set(messageId, entry);
  return entry.token;
}

// A retry can arrive after the queue row was acknowledged.
export function recoverCallToken(sessionId: string, submissionId: string) {
  for (const entry of subscriptions.values()) {
    if (entry.sessionId === sessionId && entry.submissionId === submissionId) return entry.token;
  }
}

export function readCoordinatorReply(token: string): CoordinatorReply {
  return subscriptions.get(token)?.read() ??
    { status: "error", error: "Lost contact with this request. Its outcome is unknown." };
}

export function stopWatchingCoordinator(token: string) {
  subscriptions.get(token)?.close();
}

// Removing a retained Codex item after selection does not cancel its run.
export function coordinatorMessageRemoved(sessionId: string, messageId: string) {
  const entry = byMessage.get(messageId);
  if (entry?.sessionId === sessionId && entry.phase === "queued") {
    entry.result = { status: "error", error: "The coordinator message was removed from the queue." };
  }
}

type ProactiveReply = {
  origin: "proactive"; taskId: string; sessionId: string; messageId: string; provider: string;
};
type ReplyDestination = ProactiveReply | { origin: "requested"; messageId: string; sessionId: string };
const announcements: Array<ProactiveReply & { text: string }> = [];

export function recentCoordinatorAnnouncements() {
  return announcements.slice();
}

/* Only a committed proactive event may enter the polling window. A late
 * requested answer with no remaining listener is discarded. */
export function deliverCoordinatorReply(destination: ReplyDestination, text: string) {
  const { messageId, sessionId } = destination;
  const clipped = text.length > replyLimit;
  text = text.slice(0, replyLimit);
  if (destination.origin === "requested") {
    const entry = byMessage.get(messageId);
    if (entry?.sessionId === sessionId && entry.result.status === "pending") {
      entry.result = { status: "answered", text, clipped };
    }
    return;
  }
  announcements.push({ ...destination, text });
  if (announcements.length > 256) announcements.shift();
}

export function coordinatorText(provider: string, previous: string, event: AgentStreamEvent): string {
  if (event.type === "tool.call" || event.type === "tool.result") return "";
  if (event.type !== "assistant.text") return previous;
  if (event.phase === "commentary") return "";
  const block = event.text.trim();
  // Codex sends distinct messages. Claude can split a final answer into blocks.
  if (provider === "codex") return block;
  return previous && block ? previous + "\n\n" + block : previous || block;
}

// One observer per replay attempt, including when a Codex writer conflict
// defers the same message. Never sample the session's latest assistant event.
export function coordinatorTurn(sessionId: string, messageId: string, provider: string) {
  const entry = byMessage.get(messageId);
  if (!entry || entry.sessionId !== sessionId || entry.result.status !== "pending") return;
  // Selection protects the retained queue row before the provider starts.
  entry.phase = "selected";
  let text = "";
  let completed = false;
  let error = "";
  return {
    deferred() {
      entry.phase = "queued";
    },
    observe(event: AgentStreamEvent) {
      if (event.type === "run.started") entry.phase = "running";
      if (event.type === "run.completed" || event.type === "run.failed" || event.type === "run.cancelled") {
        entry.phase = "finishing";
      }
      // Retain one extra character to detect clipping across blocks.
      text = coordinatorText(provider, text, event).slice(0, replyLimit + 1);
      if (event.type === "run.completed") completed = event.status === "completed";
      if (event.type === "run.failed") error = "The coordinator turn failed.";
      if (event.type === "run.cancelled") error = "The coordinator turn was canceled.";
    },
    finish(success: boolean) {
      if (entry.result.status !== "pending") return;
      if (!success || !completed || !text || error) {
        entry.result = { status: "error", error: error || "No completed coordinator reply could be verified." };
      } else {
        deliverCoordinatorReply({ origin: "requested", sessionId, messageId }, text);
      }
    },
  };
}
