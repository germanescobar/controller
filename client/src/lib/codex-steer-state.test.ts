import test from "node:test";
import assert from "node:assert/strict";
import { hideReplayedCodexSteers, shouldEnqueueCodexSteer } from "./codex-steer-state.js";

test("polled Codex turns still attempt native steering", () => {
  assert.equal(shouldEnqueueCodexSteer("unknown"), false);
  assert.equal(shouldEnqueueCodexSteer("active"), false);
});

test("observed terminal Codex turns enqueue instead of steering", () => {
  assert.equal(shouldEnqueueCodexSteer("terminal"), true);
});

test("transcript replay hides only the acknowledged steer with the matching ID", () => {
  const first = { type: "user_message", text: "same", eventId: "first" };
  const second = { type: "user_message", text: "same", eventId: "second" };
  const emulated = { type: "user_message", text: "same" };
  const items = [first, second, emulated];
  assert.deepEqual(hideReplayedCodexSteers(items, []), items);
  assert.deepEqual(hideReplayedCodexSteers(items, [{ id: "second" }]), [first, emulated]);
  assert.deepEqual(hideReplayedCodexSteers(items, [{ id: "first" }, { id: "second" }]), [emulated]);
});
