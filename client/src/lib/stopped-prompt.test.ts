import test from "node:test";
import assert from "node:assert/strict";
import { getStoppedPromptText } from "./stopped-prompt.ts";

const prompt = { generation: 1, text: "  original\ntext  \n" };

test("restores verbatim text, including whitespace", () => {
  assert.equal(getStoppedPromptText(prompt, 1, true, false), prompt.text);
});

test("preserves an existing draft, including a composer with only chips or attachments", () => {
  assert.equal(getStoppedPromptText(prompt, 1, true, true), null);
});

test("ignores stop responses after switching conversations or starting another turn", () => {
  assert.equal(getStoppedPromptText(prompt, 1, false, false), null);
  assert.equal(getStoppedPromptText(prompt, 2, true, false), null);
});

test("does not invent a prompt for a stream without a local submission", () => {
  assert.equal(getStoppedPromptText(null, 1, true, false), null);
});
