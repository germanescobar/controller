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

// A queue receipt can arrive while an unrelated notification is running.
// Only the server knows which local submission Stop actually interrupted.
export class CoordinatorPrompts {
  private readonly prompts = new Map<string, { text: string; origin: ConversationContext }>();

  remember(id: string, text: string, origin: ConversationContext) {
    this.prompts.set(id, { text, origin });
  }

  restore(id: string | undefined, generation: number, currentGeneration: number,
          current: ConversationContext, hasDraft: boolean): string | null {
    if (!id) return null;
    const prompt = this.prompts.get(id);
    if (!prompt) return null;
    this.prompts.delete(id);
    return getStoppedPromptText({ generation, text: prompt.text }, currentGeneration,
      prompt.origin, current, hasDraft);
  }
}
