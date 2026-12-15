import assert from "node:assert/strict";
import test from "node:test";
import { allUsage, lastWeek, metadataKey, summarizeUsage, usageRange } from "./session-usage.ts";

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
    sessionId: "a", projectId: "one", worktreeId: "main", worktreeName: "main",
    provider: "codex", model: null, lastActivity: 1, prompts: 2, toolCalls: 5, failures: 1,
  };
  const rows = [
    base,
    { ...base, sessionId: "b", model: "unknown" },
    { ...base, sessionId: "c", provider: null },
    { ...base, sessionId: "d", projectId: "two", worktreeId: "other" },
  ];
  const report = summarizeUsage(rows, allUsage);
  assert.deepEqual(report.totals, { sessions: 4, prompts: 8, toolCalls: 20, failures: 4 });
  assert.deepEqual(report.projects.map(p => p.counts.sessions), [3, 1]);
  const filtered = summarizeUsage(rows, {
    provider: metadataKey("codex"), worktree: "main", model: metadataKey(null),
  });
  assert.deepEqual(filtered.totals, { sessions: 1, prompts: 2, toolCalls: 5, failures: 1 });
  assert.deepEqual(filtered.projects, [{ id: "one", counts: filtered.totals, sessions: [base] }]);
  assert.equal(summarizeUsage(rows, { ...allUsage, provider: metadataKey(null) }).totals.sessions, 1);
});
