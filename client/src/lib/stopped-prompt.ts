export interface StoppedPrompt {
  generation: number;
  text: string;
}

interface ConversationContext {
  projectId: string;
  worktreeId?: string;
  sessionId?: string;
}

/* Only an explicit Stop caller invokes this; terminal stream events must not restore drafts. */
export function getStoppedPromptText(
  prompt: StoppedPrompt | null,
  generation: number,
  origin: ConversationContext | null,
  current: ConversationContext,
  hasDraft: boolean,
): string | null {
  const sameConversation = origin !== null &&
    origin.projectId === current.projectId &&
    origin.worktreeId === current.worktreeId &&
    origin.sessionId === current.sessionId;
  if (!prompt || prompt.generation !== generation || !sameConversation || hasDraft) return null;
  return prompt.text;
}
