import assert from "node:assert/strict";
import test from "node:test";
import { allUsage, groupTasks, lastWeek, metadataKey, summarizeUsage, usageRange } from "./session-usage.ts";

test("seven local dates include today and end at the next midnight across DST", () => {
  const previous = process.env.TZ;
  process.env.TZ = "America/New_York";
  try {
    assert.deepEqual(lastWeek(new Date("2025-03-10T03:00Z")), { from: "2025-03-03", to: "2025-03-09" });
    assert.deepEqual(usageRange("2025-03-09", "2025-03-09"), {
      start: Date.parse("2025-03-09T05:00Z"), end: Date.parse("2025-03-10T04:00Z"),
    });
    assert.equal(usageRange("2025-03-10", "2025-03-09"), null);
    assert.equal(usageRange("", "2025-03-09"), null);
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test("project counts and drill-down reconcile with totals under combined filters including unknown metadata", () => {
  const base = {
    sessionId: "a", projectId: "one", worktreeId: "main", task: { id: "issue", title: "Example" },
    provider: "codex", model: null, tokens: [], lastActivity: 1, prompts: 2, toolCalls: 5, failures: 1,
  };
  const rows = [
    base,
    { ...base, sessionId: "b", model: "unknown" },
    { ...base, sessionId: "c", provider: null },
    { ...base, sessionId: "d", projectId: "two", task: null },
  ];
  const report = summarizeUsage(rows, allUsage);
  assert.deepEqual(report.totals, { sessions: 4, prompts: 8, toolCalls: 20, failures: 4 });
  assert.deepEqual(report.projects.map(p => p.counts.sessions), [3, 1]);
  assert.deepEqual(groupTasks(rows).map(t => [t.name, t.counts.sessions]), [["Example", 3], ["Unassigned", 1]]);
  assert.equal(summarizeUsage(rows, { ...allUsage, task: metadataKey(null) }).totals.sessions, 1);
  const filtered = summarizeUsage(rows, {
    provider: metadataKey("codex"), task: metadataKey("issue"), model: metadataKey(null),
  });
  assert.deepEqual(filtered.totals, { sessions: 1, prompts: 2, toolCalls: 5, failures: 1 });
  assert.deepEqual(filtered.projects, [{ id: "one", counts: filtered.totals, sessions: [base] }]);
  assert.equal(summarizeUsage(rows, { ...allUsage, provider: metadataKey(null) }).totals.sessions, 1);
});

test("filters recompute token and price coverage, splitting mixed models without duplicating sessions", () => {
  const token = { model: "a", input: 10, cached: 30, writes: 5, output: 5, costUsd: 0.01 };
  const base = {
    sessionId: "one", projectId: "p", worktreeId: "main", task: { id: "issue", title: "Example" },
    provider: "codex", model: "saved", lastActivity: 1, prompts: 1, toolCalls: 1, failures: 0,
    tokens: [token],
  };
  const rows = [
    base,
    { ...base, sessionId: "two", tokens: [token, { ...token, model: "b", costUsd: null }] },
    { ...base, sessionId: "three", provider: null, tokens: [] },
  ];
  const report = summarizeUsage(rows, allUsage);
  assert.deepEqual(report.usage, {
    measured: 2, priced: 1, total: 150, input: 30, cached: 90, writes: 15, output: 15, costUsd: 0.02,
  });
  assert.deepEqual(report.models.map(m => [m.name, m.sessions.length]), [["a", 2], ["b", 1]]);
  assert.equal(report.models[1].sessions[0].tokens.length, 1);
  const missing = summarizeUsage(rows, { ...allUsage, provider: metadataKey(null) });
  assert.equal(missing.usage.costUsd, null);
  assert.equal(missing.usage.measured, 0);
  assert.equal(missing.totals.sessions, 1);
});
