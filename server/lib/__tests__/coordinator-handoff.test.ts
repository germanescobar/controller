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
