import type { AgentEvent } from "../api.ts";
import { parseSelectionBlock } from "../../../shared/diff-selection.ts";
import { parseMentionBlock } from "./file-picker.ts";
import { parseSkillMarkers } from "./skill-picker.ts";
import { parseFollowUpMarker } from "./follow-up-markers.ts";

// Use the same context order as the transcript bubbles. Never replay
// resolved files, selections or skill instructions as editable prose.
export function sentMessages(
  items: readonly ({ kind: "working_group" } | { kind: "event"; event: AgentEvent })[],
  pending: string | null,
  stream: readonly { type: string; text?: unknown }[],
): string[] {
  const messages: string[] = [];
  function add(raw: unknown, origin?: unknown) {
    if (typeof raw !== "string" || (origin != null && origin !== "user")) return;
    const afterMentions = parseMentionBlock(raw).text;
    const text = parseSkillMarkers(parseSelectionBlock(afterMentions).text).text;
    if (!text.trim() || text.startsWith("The user answered your AskUserQuestion tool request:\n")) return;
    // Older transcripts did not record the queue origin.
    if (!origin && (parseFollowUpMarker(text) || text.startsWith("Continue working toward the active goal."))) return;
    messages.push(text);
  }
  for (const item of items) {
    if (item.kind !== "event" || item.event.type !== "user_message") continue;
    const { data } = item.event;
    if (!data.hidden && !data.proactive) add(data.text, data.origin);
  }
  add(pending, "user");
  for (const item of stream) {
    if (item.type === "user_message") add(item.text, "user");
  }
  return messages.reverse();
}

export interface HistoryCursor {
  messages: string[];
  index: number;
  draftCaret: number;
  draftText: string;
  submissionId?: string;
}

// Keep a stable snapshot while polling appends or reconciles transcript turns.
// Undefined leaves the key to the textarea. Null returns to the saved draft.
export function moveHistory(
  current: HistoryCursor | null,
  direction: 1 | -1,
  start: () => Omit<HistoryCursor, "index">,
): HistoryCursor | null | undefined {
  if (!current && direction < 0) return undefined;
  const index = (current?.index ?? -1) + direction;
  if (index < 0) return null;
  const snapshot = current ?? start();
  if (index >= snapshot.messages.length) return undefined;
  return { ...snapshot, index };
}

// A single visual line has no vertical caret movement. For multiline
// input (including soft wraps), leave the arrows alone until the edge.
export function historyDirection(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "altKey" | "metaKey" | "shiftKey" | "isComposing">,
  start: number, end: number, length: number, multiline: boolean,
): 1 | -1 | 0 {
  if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey ||
      event.isComposing || start !== end) return 0;
  if (event.key === "ArrowUp" && (!multiline || start === 0)) return 1;
  if (event.key === "ArrowDown" && (!multiline || end === length)) return -1;
  return 0;
}
