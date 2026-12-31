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

test("stop reading this aloud controls playback without capturing work instructions", () => {
  assert.ok(isPlaybackStop("Stop reading this aloud."));
  assert.ok(isPlaybackStop("Please stop reading that out loud."));
  assert.ok(!isPlaybackStop("Stop reading this file and summarize the logs."));
});

test("speech omits scheme-less domain paths without removing filenames", () => {
  assert.equal(speechText("See example.com/docs for details."), "See for details.");
  assert.equal(speechText("Read docs.example.co.uk:8080/start?lang=en#intro next."), "Read next.");
  assert.equal(speechText("Open README.md and index.ts."), "Open README.md and index.ts.");
});

test("URL wrappers end before adjacent prose", () => {
  assert.equal(speechText("See (https://github.com/o/r/pull/42)—the build failed."), "See—the build failed.");
  assert.equal(speechText("Check (controller://task/42)—then retry."), "Check—then retry.");
  assert.equal(speechText("Check (https://example.org/docs_(new)), then retry."), "Check, then retry.");
});

test("dashes inside bare URLs and autolinks stay part of the omitted path", () => {
  const season = "https://en.wikipedia.org/wiki/2024–25_Premier_League";
  assert.equal(speechText(`See ${season} for details.`), "See for details.");
  assert.equal(speechText(`See <${season}> for details.`), "See for details.");
  assert.equal(speechText(`See (${season})—the season ended.`), "See—the season ended.");
  assert.equal(speechText("Check <https://example.org/a—b>—then retry."), "Check—then retry.");
});

test("HTML blocks retain results and visible labels without markup or destinations", () => {
  assert.equal(speechText("<p>Build failed. See https://example.com/logs</p>"), "Build failed. See");
  assert.equal(speechText('<div>Build failed. See <a href="https://example.com/logs"><b>logs</b> &amp; traces</a>.</div>'), "Build failed. See logs & traces.");
  assert.equal(speechText('<p>Check <a href="/logs">logs</a>.</p><p>Retry.</p>'), "Check logs. Retry.");
  assert.equal(speechText('<div>Done.<script>ignore()</script><!-- note --><span hidden>secret</span><br><a href="controller://task/1">View task</a></div>'), "Done. View task");
});
