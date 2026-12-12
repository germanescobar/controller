import { useLayoutEffect, useRef, useState } from "react";
import { loadComposerDraft, type ComposerDraft } from "./composer-draft.ts";
import type { HistoryCursor } from "./composer-history.ts";

// Browsing changes the displayed message, never the identity of the draft
// awaiting a receipt. A real edit (even back to identical text) replaces it.
export function useComposerSubmission(key: string, initial: ComposerDraft, context: object) {
  const [draft, setDraft] = useState({ text: initial.text });
  const [history, setHistory] = useState<HistoryCursor | null>(null);
  const message = history ? history.messages[history.index] : draft.text;
  const current = useRef({ key, draft, context, id: initial.submissionId });

  useLayoutEffect(() => {
    const previous = current.current;
    if (previous.key !== key || previous.draft !== draft || previous.context !== context) {
      const id = previous.key !== key ? loadComposerDraft(key).submissionId : undefined;
      current.current = { key, draft, context, id };
    }
  }, [key, draft, context]);

  function setMessage(text: string) {
    setHistory(null);
    setDraft({ text });
  }

  function beginSubmission(text: string, createId?: () => string) {
    // Sending a preview promotes it to a new, retryable draft.
    if (history) {
      const sent = { text };
      setHistory(null);
      setDraft(sent);
      current.current = { key, draft: sent, context, id: undefined };
    }
    const submission = current.current;
    const id = createId ? (submission.id ??= createId()) : undefined;
    return { id, isCurrent: () => current.current === submission };
  }

  function clearSubmittedText() {
    setDraft({ text: "" });
    // Preserve a preview opened during the request. Down now returns to empty.
    setHistory(cursor => cursor && cursor !== history ? { ...cursor, draftCaret: 0 } : null);
  }

  return {
    textDraft: draft, message, setMessage, history, setHistory,
    beginSubmission, clearSubmittedText, currentSubmission: current,
  };
}
