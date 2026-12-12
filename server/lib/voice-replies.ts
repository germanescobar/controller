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
  selected = false;
  result: CoordinatorReply = { status: "pending" };
  private timer = setTimeout(() => this.close(), 90_000).unref();

  constructor(readonly sessionId: string, readonly messageId: string) {}

  read() {
    this.timer.refresh();
    return this.result;
  }

  close() {
    clearTimeout(this.timer);
    subscriptions.delete(this.token);
    byMessage.delete(this.messageId);
  }
}

export function watchCoordinator(sessionId: string, messageId: string) {
  const entry = new Subscription(sessionId, messageId);
  subscriptions.set(entry.token, entry);
  byMessage.set(messageId, entry);
  return entry.token;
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
  if (entry?.sessionId === sessionId && !entry.selected) {
    entry.result = { status: "error", error: "The coordinator message was removed from the queue." };
  }
}

// One observer per replay attempt, including when a Codex writer conflict
// defers the same message. Never sample the session's latest assistant event.
export function coordinatorTurn(sessionId: string, messageId: string, provider: string) {
  const entry = byMessage.get(messageId);
  if (!entry || entry.sessionId !== sessionId || entry.result.status !== "pending") return;
  entry.selected = true;
  let text = "";
  let completed = false;
  let error = "";
  return {
    deferred() {
      entry.selected = false;
    },
    observe(event: AgentStreamEvent) {
      // A progress message before a tool call is not a final answer.
      if (event.type === "tool.call") text = "";
      if (event.type === "assistant.text") {
        // Codex emits separate completed messages, including progress. Claude
        // can emit several text blocks for a single final message.
        const block = event.text.trim();
        if (provider === "codex") text = block;
        else if (block && text.length <= replyLimit) {
          // Retain one extra character to detect clipping across blocks.
          text = (text ? text + "\n\n" + block : block).slice(0, replyLimit + 1);
        }
      }
      if (event.type === "run.completed") completed = event.status === "completed";
      if (event.type === "run.failed") error = "The coordinator turn failed.";
      if (event.type === "run.cancelled") error = "The coordinator turn was canceled.";
    },
    finish(success: boolean) {
      if (entry.result.status !== "pending") return;
      if (!success || !completed || !text || error) {
        entry.result = { status: "error", error: error || "No completed coordinator reply could be verified." };
      } else {
        entry.result = { status: "answered", text: text.slice(0, replyLimit), clipped: text.length > replyLimit };
      }
    },
  };
}
