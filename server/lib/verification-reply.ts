// The approval is already published as a task transition. Reserve one sentence
// for it in the verifier's chat reply so Voice can pass other content through.
const approvalPrefix = "I verified and approved ";
export const approvalReplyInstructions =
  `After a successful approve, use one sentence of the form "${approvalPrefix}<result>." for the approval alone. ` +
  "Put any new information or user request in a separate sentence after it.";

const sentences = new Intl.Segmenter("en", { granularity: "sentence" });

export function approvalFollowUp(reply?: string) {
  if (!reply?.startsWith(approvalPrefix)) return reply;
  const opening = sentences.segment(reply).containing(0)?.segment;
  if (!opening || !/\.["”]?\s*$/u.test(opening)) return reply;
  return reply.slice(opening.length).trim();
}
