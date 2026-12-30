import assert from "node:assert/strict";
import test from "node:test";
import { callHistoryContext, hasPlayback } from "../call-history.js";
import { appendEvent, eventsFilePath } from "../sessions.js";
import { withTaskFixture } from "./task-fixtures.js";

test("first follow-up recovers interrupted and complete announcements across long turns", async () => {
  await withTaskFixture([{ id: "main", isMain: true, name: "main" }], async fixture => {
    const root = fixture.worktreePath("main");
    const sessionId = "coordinator";
    let n = 0;
    const write = (data: Record<string, unknown>, type = "voice_playback") =>
      appendEvent(root, sessionId, { sessionId, id: String(++n), type, timestamp: new Date().toISOString(), data });
    assert.equal(await callHistoryContext(root, sessionId), "");
    await write({ kind: "announcement", text: "Build paused", partial: true });
    await write({ kind: "announcement", text: "Review ready" });
    for (let i = 0; i < 8; i++) await write({ kind: "announcement", text: "Next " + i });
    for (let i = 0; i < 110; i++) await write({ text: "tool noise" }, "tool_result");
    const context = await callHistoryContext(root, sessionId);
    assert.match(context, /"partial":true,"text":"Build paused".*Review ready.*Next 7/s);
    assert.doesNotMatch(context, /tool noise/);
    assert.equal(await hasPlayback(root, sessionId, "1"), true);
    assert.equal(await callHistoryContext(root, "other"), "");
    for (let i = 0; i < 10; i++) await write({ kind: "reply", text: "x".repeat(1500) });
    const overflow = await callHistoryContext(root, sessionId);
    assert.match(overflow, /Build paused/);
    assert.ok(overflow.includes(JSON.stringify(eventsFilePath(root, sessionId))));
    assert.ok(Buffer.byteLength(overflow) < 12000);
  });
});
