import test from "node:test";
import assert from "node:assert/strict";
import { CoordinatorPrompts, getStoppedPromptText } from "./stopped-prompt.ts";

const context = { projectId: "project", worktreeId: "worktree", sessionId: "session" };
const prompt = { generation: 1, text: "  original\ntext  \n" };

test("restores verbatim text, including whitespace", () => {
  assert.equal(getStoppedPromptText(prompt, 1, context, context, false), prompt.text);
});

test("preserves an existing draft, including a composer with only chips or attachments", () => {
  assert.equal(getStoppedPromptText(prompt, 1, context, context, true), null);
});

test("ignores stop responses after switching conversations or starting another turn", () => {
  assert.equal(getStoppedPromptText(prompt, 1, context, { ...context, sessionId: "other" }, false), null);
  assert.equal(getStoppedPromptText(prompt, 2, context, context, false), null);
});

test("does not invent a prompt for a stream without a local submission", () => {
  assert.equal(getStoppedPromptText(null, 1, context, context, false), null);
});


test("restores after SSE completion clears live context before the Stop response", async () => {
  const liveContext: { current: typeof context | null } = { current: context };
  const stopContext = liveContext.current;
  let completeStop = () => {};
  const stopResponse = new Promise<void>((resolve) => { completeStop = resolve; });
  const restore = async () => {
    await stopResponse;
    return getStoppedPromptText(prompt, 1, stopContext, context, false);
  };
  const result = restore();
  liveContext.current = null;
  completeStop();
  assert.equal(await result, prompt.text);
});

test("rejects missing origin and changes to any conversation scope", () => {
  assert.equal(getStoppedPromptText(prompt, 1, null, context, false), null);
  for (const key of ["projectId", "worktreeId", "sessionId"] as const) {
    assert.equal(getStoppedPromptText(prompt, 1, context, { ...context, [key]: "other" }, false), null);
  }
});

test("coordinator Stop restores only the interrupted local submission, once", () => {
  const prompts = new CoordinatorPrompts();
  prompts.remember("running", prompt.text, context);
  prompts.remember("waiting", "next", context);
  assert.equal(prompts.restore(undefined, 2, 2, context, false), null, "notification");
  assert.equal(prompts.restore("remote", 2, 2, context, false), null);
  assert.equal(prompts.restore("running", 2, 2, context, false), prompt.text);
  assert.equal(prompts.restore("running", 2, 2, context, false), null);
  assert.equal(prompts.restore("waiting", 2, 2, context, false), "next");
});

test("coordinator Stop respects edits, navigation and sends during the request", () => {
  const prompts = new CoordinatorPrompts();
  for (const id of ["edit", "switch", "send"]) prompts.remember(id, prompt.text, context);
  assert.equal(prompts.restore("edit", 1, 1, context, true), null);
  assert.equal(prompts.restore("switch", 1, 1, { ...context, sessionId: "other" }, false), null);
  assert.equal(prompts.restore("send", 1, 2, context, false), null);
});
