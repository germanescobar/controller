import test from "node:test";
import assert from "node:assert/strict";
import { handoffSource } from "../coordinator-handoff.js";
import type { AgentEvent } from "../sessions.js";

test("handoff excludes tool output and bounds conversational context", () => {
  const event = (type: string, text: string): AgentEvent => ({ id: "e", sessionId: "s", timestamp: "", type, data: { text } });
  const source = handoffSource([event("user_message", "Ship the queue"), event("tool_result", "secret tool output"), event("assistant_response", "Decision: reuse rows")]);
  assert.match(source, /Ship the queue/);
  assert.match(source, /Decision: reuse rows/);
  assert.doesNotMatch(source, /secret tool output/);
  assert.ok(handoffSource(Array.from({ length: 1000 }, () => event("user_message", "x".repeat(5000)))).length <= 18000);
});

test("whole recent turns survive tool-heavy history and missing-key fallback remains bounded", async () => {
  const { withTaskFixture } = await import("./task-fixtures.js");
  const { appendEvent } = await import("../sessions.js");
  const { generateCoordinatorHandoff, fallbackHandoff } = await import("../coordinator-handoff.js");
  await withTaskFixture([{ id: "main", name: "main", isMain: true }], async (fixture) => {
    const oldKey = process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    try {
      await appendEvent(fixture.worktreePath("main"), "s", { id: "objective", sessionId: "s", timestamp: "", type: "user_message", data: { text: "Keep project navigation direct" } });
      for (let i = 0; i < 450; i++) await appendEvent(fixture.worktreePath("main"), "s", { id: `tool-${i}`, sessionId: "s", timestamp: "", type: "tool_result", data: { text: "Excluded tool output" } });
      const handoff = await generateCoordinatorHandoff(fixture.worktreePath("main"), "s");
      assert.match(handoff, /Keep project navigation direct/);
      assert.doesNotMatch(handoff, /Excluded tool output/);
      assert.ok(fallbackHandoff("user_message: " + "x".repeat(5000)).length < 1000);
    } finally {
      if (oldKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = oldKey;
    }
  });
});

test("assistant text blocks preserve decisions without embedding tool blocks", () => {
  const source = handoffSource([{ id: "a", sessionId: "s", timestamp: "", type: "assistant_response", data: { content: [{ type: "text", text: "Decision: direct navigation" }, { type: "tool_result", text: "Excluded output" }] } }]);
  assert.match(source, /Decision: direct navigation/);
  assert.doesNotMatch(source, /Excluded output/);
});
