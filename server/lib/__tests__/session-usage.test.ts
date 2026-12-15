import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { projectStoreDir } from "../paths.js";
import { eventsFilePath } from "../sessions.js";
import { sessionUsage } from "../session-usage.js";
import { plantSession, withTaskFixture } from "./task-fixtures.js";

const worktrees = [
  { id: "main", name: "main", isMain: true },
  { id: "feature", name: "feature", isMain: false },
];
const start = Date.parse("2025-03-09T00:00:00-05:00");
const end = Date.parse("2025-03-10T00:00:00-04:00");
const createdAt = "2024-01-01T00:00:00Z";

test("counts persisted activity in [start, end) even with a stale header, excluding echoes and copied history", async () => {
  await withTaskFixture(worktrees, async fixture => {
    const id = "old";
    plantSession(fixture, "main", { id, createdAt, firstMessage: "seed" });
    const dir = fixture.worktreePath("main");
    const file = eventsFilePath(dir, id);
    const events = [
      ["user_message", start - 1, { text: "before" }],
      ["user_message", start, { text: "before" }],
      ["user_message", start, { text: "private" }],
      ["user_message", start, { text: "private" }],
      ["user_message", start, { text: "private", source: "codex_steer" }],
      ["tool_call", start, {}],
      ["tool_result", start, { isError: true }],
      ["run.failed", start, { error: "offline" }],
      ["error", start, { text: "offline" }],
      ["error", start, { text: "queue failed", verificationId: "retry" }],
      ["user_input_response", start, {}],
      ["run.failed", start, { error: "provider failed", verificationId: "retry" }],
      ["run_cancelled", start, {}],
      ["tool_call", end - 1, {}],
      ["tool_call", end, {}],
    ] as const;
    const lines = events.map(([type, time, data], index) => JSON.stringify({
      id: String(index), sessionId: id, timestamp: new Date(time).toISOString(), type, data,
    }));
    writeFileSync(file, [...lines, lines[5], "{partial"].join("\n"));
    plantSession(fixture, "feature", { id: "branch", createdAt, firstMessage: "seed" });
    writeFileSync(eventsFilePath(fixture.worktreePath("feature"), "branch"), lines.join("\n"));
    plantSession(fixture, "main", { id: "empty", createdAt });
    const header = path.join(projectStoreDir(dir), "sessions", id + ".json");
    writeFileSync(header, JSON.stringify({ id, createdAt, messages: ["private"] }));
    const original = readFileSync(file);
    assert.deepEqual(await sessionUsage(start, end), [{
      sessionId: id, projectId: fixture.projectId, worktreeId: "main", worktreeName: "main",
      title: undefined, provider: null, model: null, prompts: 2, toolCalls: 2, failures: 2, lastActivity: end - 1,
    }]);
    assert.deepEqual(readFileSync(file), original);
    assert.deepEqual(await sessionUsage(start, end, "other"), []);
    assert.deepEqual(await sessionUsage(end + 1, end + 100), []);
  });
});

test("counts a session with only assistant activity once across duplicate stores", async () => {
  await withTaskFixture(worktrees, async fixture => {
    for (const { id } of worktrees) {
      plantSession(fixture, id, {
        id: "one", createdAt, lastActiveAt: id === "main" ? new Date(start).toISOString() : createdAt,
        firstMessage: "seed",
      });
      writeFileSync(eventsFilePath(fixture.worktreePath(id), "one"), JSON.stringify({
        id: "event", sessionId: "one", type: "assistant_response", timestamp: new Date(start).toISOString(), data: {},
      }));
    }
    const rows = await sessionUsage(start, end, fixture.projectId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].worktreeId, "main");
    assert.equal(rows[0].prompts, 0);
  });
});

test("merges divergent stores even when the preferred copy has no activity in range", async () => {
  await withTaskFixture(worktrees, async fixture => {
    const sessionId = "divergent";
    const call = (id: string, time: number) => JSON.stringify({
      id, sessionId, type: "tool_call", timestamp: new Date(time).toISOString(), data: {},
    });
    for (const { id } of worktrees) {
      plantSession(fixture, id, {
        id: sessionId, createdAt, lastActiveAt: new Date(id === "main" ? end : start).toISOString(),
        firstMessage: "seed",
      });
    }
    const main = eventsFilePath(fixture.worktreePath("main"), sessionId);
    const feature = eventsFilePath(fixture.worktreePath("feature"), sessionId);
    writeFileSync(main, call("outside", end));
    writeFileSync(feature, call("inside", start));

    const rows = await sessionUsage(start, end, fixture.projectId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].toolCalls, 1);
    assert.equal(rows[0].lastActivity, start);

    const shared = call("shared", start);
    writeFileSync(main, [shared, call("main-only", end - 1), call("outside", end)].join("\n"));
    writeFileSync(feature, [shared, call("feature-only", start + 1)].join("\n"));
    const merged = await sessionUsage(start, end, fixture.projectId);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].worktreeId, "main");
    assert.equal(merged[0].toolCalls, 3);
    assert.equal(merged[0].lastActivity, end - 1);
  });
});
