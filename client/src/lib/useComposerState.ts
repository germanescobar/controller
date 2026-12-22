import { useMemo, useState } from "react";
import type { AgentSkill } from "../api.ts";
import type { SelectionMention } from "../../../shared/diff-selection.ts";
import { loadComposerDraft, type ComposerDraft } from "./composer-draft.ts";
import type { FileMention } from "./file-picker.ts";
import { useComposerSubmission } from "./useComposerSubmission.ts";

/*
 * Everything the user is composing for the next turn: text (with history
 * browsing and submission receipts), skill chips, `@` mentions, line-range
 * selections and attachments (issue #563).
 *
 * SessionView stays mounted across conversation switches within a worktree,
 * so a new draft key reloads the stored text and skills during render, before
 * the new view paints. `onViewChange` lets the caller reset its own per-view
 * options (provider, model, ...) in the same pass.
 */
export function useComposerState<Attachment>(
  key: string,
  initial: ComposerDraft,
  onViewChange: (draft: ComposerDraft) => void,
) {
  const [composerAttachments, setComposerAttachments] = useState<Attachment[]>([]);
  const [activeSkills, setActiveSkills] = useState<AgentSkill[]>(initial.skills);
  const [activeMentions, setActiveMentions] = useState<FileMention[]>([]);
  const [activeSelections, setActiveSelections] = useState<SelectionMention[]>([]);
  // Identity changes whenever a chip changes, which ends the current
  // submission receipt: a retry with different context is a new message.
  const composerContext = useMemo(
    () => ({ composerAttachments, activeSkills, activeMentions, activeSelections }),
    [composerAttachments, activeSkills, activeMentions, activeSelections],
  );
  const submission = useComposerSubmission(key, initial, composerContext);

  const [viewKey, setViewKey] = useState(key);
  if (viewKey !== key) {
    const draft = loadComposerDraft(key);
    setViewKey(key);
    submission.setMessage(draft.text);
    setActiveSkills(draft.skills);
    onViewChange(draft);
  }

  const hasComposerContext = activeSkills.length > 0 || composerAttachments.length > 0;
  return {
    ...submission,
    composerAttachments,
    setComposerAttachments,
    activeSkills,
    setActiveSkills,
    activeMentions,
    setActiveMentions,
    activeSelections,
    setActiveSelections,
    composerContext,
    hasComposerContext,
    hasComposerContent: Boolean(submission.message.trim()) || hasComposerContext,
  };
}
