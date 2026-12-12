import assert from "node:assert/strict";
import test from "node:test";
import { historyDirection, moveHistory, sentMessages } from "./composer-history.ts";

function turn(text: string, data = {}, type = "user_message") {
  return {
    kind: "event" as const,
    event: { id: "e", sessionId: "session", timestamp: "", type, data: { text, ...data } },
  };
}

test("recall follows visible turn order including a stopped message and live steers", () => {
  const items = [
    turn("first"), turn("reply", {}, "assistant_response"), { kind: "working_group" as const },
    turn("stopped", { origin: "user" }), turn("cancelled", {}, "run.cancelled"),
  ];
  assert.deepEqual(sentMessages(items, null, []), ["stopped", "first"]);
  assert.deepEqual(sentMessages(items, "pending", [
    { type: "user_message", text: "steer" }, { type: "error", text: "failure" },
  ]), ["steer", "pending", "stopped", "first"]);
});

test("recall strips serialized context without flattening editable multiline text", () => {
  const raw = "<mentions>\n- file: a.ts\n</mentions>\n\n" +
    "<selections>\n- b.ts:1-2\n</selections>\n\n[/skill: check] [/skill: review] first\nsecond";
  assert.deepEqual(sentMessages([turn(raw), turn("[/skill: check]"), turn(" ")], null, []), ["first\nsecond"]);
});

test("automated and hidden turns stay out of recall, including legacy follow-ups", () => {
  const items = [
    ...["wake", "task", "goal", "monitor", "send"].map(origin => turn("generated", { origin })),
    turn("hidden", { hidden: true }), turn("notification", { proactive: true }),
    turn("[/monitor: CI] passed"), turn("[/from: Parent] controller://id check this"),
    turn("Continue working toward the active goal. Test"),
    turn("The user answered your AskUserQuestion tool request:\n- Continue"),
    turn("same"), turn("same", { origin: "user" }),
  ];
  assert.deepEqual(sentMessages(items, null, []), ["same", "same"]);
});

const up = {
  key: "ArrowUp", shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, isComposing: false,
};
const down = { ...up, key: "ArrowDown" };

test("ordinary arrows browse single lines but preserve vertical caret movement and selections", () => {
  assert.equal(historyDirection(up, 3, 3, 3, false), 1);
  assert.equal(historyDirection(down, 0, 0, 3, false), -1);
  assert.equal(historyDirection(up, 3, 3, 3, true), 0);
  assert.equal(historyDirection(down, 0, 0, 3, true), 0);
  assert.equal(historyDirection(up, 0, 0, 3, true), 1);
  assert.equal(historyDirection(down, 3, 3, 3, true), -1);
  assert.equal(historyDirection(up, 0, 3, 3, false), 0);
  for (const modifier of ["shiftKey", "ctrlKey", "altKey", "metaKey", "isComposing"]) {
    assert.equal(historyDirection({ ...up, [modifier]: true }, 0, 0, 0, false), 0);
  }
});

test("Up snapshots newest first, Down returns to the untouched draft, and neither end wraps", () => {
  const start = () => ({
    messages: ["last", "first"], draftText: "  my draft\n", draftCaret: 2, submissionId: "retry",
  });
  const unexpected = (): never => assert.fail("history should not refresh while browsing");
  assert.equal(moveHistory(null, -1, unexpected), undefined);
  assert.equal(moveHistory(null, 1, () => ({ ...start(), messages: [] })), undefined);
  const last = moveHistory(null, 1, start);
  assert.ok(last);
  assert.equal(last.messages[last.index], "last");
  const first = moveHistory(last, 1, unexpected);
  assert.ok(first);
  assert.equal(first.messages[first.index], "first");
  assert.equal(moveHistory(first, 1, unexpected), undefined);
  assert.deepEqual(moveHistory(first, -1, unexpected), last);
  assert.deepEqual(last, { ...start(), index: 0 });
  assert.equal(moveHistory(last, -1, unexpected), null);
});
