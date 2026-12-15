import type { ModelUsage, SessionUsage } from "../../../shared/session-usage.ts";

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

export const allUsage = { task: "", provider: "", model: "" };

export function summarizeUsage(rows: SessionUsage[], filters: typeof allUsage) {
  const groups = new Map<string, SessionUsage[]>();
  const models = new Map<string | null, SessionUsage[]>();
  const selected = rows.filter(row =>
    (!filters.task || taskKey(row) === filters.task) &&
    (!filters.provider || metadataKey(row.provider) === filters.provider) &&
    (!filters.model || metadataKey(row.model) === filters.model)
  );
  for (const row of selected) {
    const group = groups.get(row.projectId) ?? [];
    group.push(row);
    groups.set(row.projectId, group);
    for (const tokens of row.tokens) {
      const sessions = models.get(tokens.model) ?? [];
      sessions.push({ ...row, tokens: [tokens] });
      models.set(tokens.model, sessions);
    }
  }
  return {
    totals: totals(selected),
    usage: tokenTotals(selected),
    models: Array.from(models, ([model, sessions]) => ({
      id: metadataKey(model), name: model ?? "Unknown", sessions, counts: totals(sessions),
    })),
    projects: Array.from(groups, ([id, sessions]) => ({ id, sessions, counts: totals(sessions) })),
  };
}

export function taskKey(row: SessionUsage) {
  return metadataKey(row.task?.id ?? null);
}

export function groupTasks(rows: SessionUsage[]) {
  const tasks = new Map<string, SessionUsage[]>();
  for (const row of rows) {
    const id = taskKey(row);
    const sessions = tasks.get(id) ?? [];
    sessions.push(row);
    tasks.set(id, sessions);
  }
  return Array.from(tasks, ([id, sessions]) => ({
    id, name: sessions[0].task?.title ?? "Unassigned", sessions, counts: totals(sessions),
  }));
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

export function tokenTotals(rows: SessionUsage[]) {
  const tokens = sumTokens(rows.flatMap(row => row.tokens));
  const measured = rows.filter(row => row.tokens.length > 0).length;
  const priced = rows.filter(row => row.tokens.length && row.tokens.every(t => t.costUsd !== null)).length;
  return { ...tokens, measured, priced };
}

function sumTokens(tokens: ModelUsage[]) {
  let input = 0, cached = 0, writes = 0, output = 0;
  let costUsd: number | null = null;
  for (const row of tokens) {
    input += row.input;
    cached += row.cached;
    writes += row.writes;
    output += row.output;
    if (row.costUsd !== null) costUsd = (costUsd ?? 0) + row.costUsd;
  }
  return { input, cached, writes, output, total: input + cached + writes + output, costUsd };
}
