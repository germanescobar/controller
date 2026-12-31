import test from "node:test";
import assert from "node:assert/strict";
import { speechText } from "./speech-text";
import { isPlaybackStop } from "./push-to-talk";

test("only standalone playback commands stay local", () => {
  for (const text of ["Stop.", " STOP! ", "Please, stop.", "Stop talking, please.", "stop speaking", "Stop reading.", "Could you stop the audio?", "stop playback", "Stop playing the audio."]) {
    assert.ok(isPlaybackStop(text), text);
  }
  for (const text of ["Stop the agent", "stop working", "stop the task", "don't stop", "stop and explain", "why did it stop?", "Stop reading the file", "Cancel"]) {
    assert.ok(!isPlaybackStop(text), text);
  }
});

test("speech retains link labels and surrounding text without destinations", () => {
  const pr = "https://github.com/owner/project/pull/123/files?diff=split#discussion";
  const task = "controller://project/one/worktree/two/session/three";
  assert.equal(speechText(`See [**PR #123**](${pr} "title") and [the task](${task}).`), "See PR #123 and the task.");
  assert.equal(speechText("[guide](https://example.org/docs_(new)) and [notes][ref]\n\n[ref]: https://example.org"), "guide and notes");
  assert.equal(speechText(`Passed (${pr}). See <${task}> next.`), "Passed. See next.");
  assert.equal(speechText("Done. `controller://a/b` www.example.org/path"), "Done.");
  assert.equal(speechText(`[${pr}](${pr})`), "Link in chat.");
  assert.equal(speechText("Merged. github.com/org/project/pull/42"), "Merged.");
  assert.equal(speechText("Use a/b and PR #42."), "Use a/b and PR #42.");
});
