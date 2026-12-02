export interface StoppedPrompt {
  generation: number;
  text: string;
}

/* Only an explicit Stop caller invokes this; terminal stream events must not restore drafts. */
export function getStoppedPromptText(
  prompt: StoppedPrompt | null,
  generation: number,
  sameConversation: boolean,
  hasDraft: boolean,
): string | null {
  if (!prompt || prompt.generation !== generation || !sameConversation || hasDraft) return null;
  return prompt.text;
}
