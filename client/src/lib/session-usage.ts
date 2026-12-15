import type { SessionUsage } from "../../../shared/session-usage.ts";

export function lastWeek(today = new Date()) {
  const first = new Date(today);
  first.setDate(first.getDate() - 6);
  return { from: calendarDate(first), to: calendarDate(today) };
}

export function usageRange(from: string, to: string) {
  const start = new Date(from + "T00:00");
  const end = new Date(to + "T00:00");
  if (!from || !to || calendarDate(start) !== from || calendarDate(end) !== to || start > end) return null;
  end.setDate(end.getDate() + 1);
  end.setHours(0, 0, 0, 0);
  return { start: start.getTime(), end: end.getTime() };
}

function calendarDate(date: Date) {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export const allUsage = { worktree: "", provider: "", model: "" };

export function summarizeUsage(rows: SessionUsage[], filters: typeof allUsage) {
  const groups = new Map<string, SessionUsage[]>();
  const selected = rows.filter(row =>
    (!filters.worktree || row.worktreeId === filters.worktree) &&
    (!filters.provider || metadataKey(row.provider) === filters.provider) &&
    (!filters.model || metadataKey(row.model) === filters.model)
  );
  for (const row of selected) {
    const group = groups.get(row.projectId) ?? [];
    group.push(row);
    groups.set(row.projectId, group);
  }
  return {
    totals: totals(selected),
    projects: Array.from(groups, ([id, sessions]) => ({ id, sessions, counts: totals(sessions) })),
  };
}

export function metadataKey(value: string | null) {
  return value === null ? "unknown" : "value:" + value;
}

function totals(rows: SessionUsage[]) {
  return rows.reduce((sum, row) => {
    sum.prompts += row.prompts;
    sum.toolCalls += row.toolCalls;
    sum.failures += row.failures;
    return sum;
  }, { sessions: rows.length, prompts: 0, toolCalls: 0, failures: 0 });
}
