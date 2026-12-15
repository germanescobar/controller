import { stat } from "node:fs/promises";
import type { SessionUsage } from "../../shared/session-usage.js";
import { readJsonRegistry, validateArray } from "./json-registry.js";
import { worktreesRegistryFile } from "./paths.js";
import { providerLogs } from "./provider-logs.js";
import { aggregateUsage, mergeMeasurement, type Measurement } from "./provider-usage.js";
import { getProjectIds } from "./projects.js";
import { pickOwner } from "./session-collision.js";
import { eventsFilePath, type SessionHeader } from "./sessions.js";
import { listTasks } from "./tasks.js";
import { activityRecords, countActivity, type ActivitySource } from "./usage-activity.js";
import { ignoreMissing, projectHistory, sessionHeaders, type UsageHistory } from "./usage-history.js";
import type { Worktree } from "./worktrees.js";

interface Candidate {
  worktree: Worktree;
  worktreeId: string;
  session: SessionHeader;
  eventsSize: number;
  eventsMtimeMs: number;
}

interface Copies {
  live: Candidate[];
  history: Map<string, UsageHistory>;
}

/** Only read registered stores. getProjectWorktrees can create a main worktree. */
export async function sessionUsage(start: number, end: number, projectId?: string): Promise<SessionUsage[]> {
  const projects = (await getProjectIds()).filter(id => !projectId || id === projectId);
  const file = worktreesRegistryFile();
  const { value: worktrees } = await readJsonRegistry<Worktree[]>(file, {
    defaultValue: [], backup: file + ".bak", validate: validateArray<Worktree>,
  });
  // Match findTaskBySessionId's newest-first precedence, including completed tasks.
  const tasks = new Map<string, NonNullable<SessionUsage["task"]>>();
  for (const task of await listTasks()) {
    if (projectId && task.projectId !== projectId) continue;
    for (const id of task.sessionIds) {
      const key = task.projectId + ":" + id;
      if (!tasks.has(key)) tasks.set(key, { id: task.id, title: task.title });
    }
  }

  const rows: SessionUsage[] = [];
  const readTokens = providerLogs(start, end);
  for (const project of projects) {
    const copies = await collectCopies(project, worktrees.filter(tree => tree.projectId === project));
    for (const [sessionId, { live, history }] of copies) {
      if (!history.size && live.every(copy => Date.parse(copy.session.createdAt) >= end)) continue;
      const owner = live.length ? pickOwner(live) : undefined;
      const session = owner?.session ?? history.values().next().value?.session;
      if (!session) continue;
      const requests = new Map<string, Measurement>();
      const sources: ActivitySource[] = [];
      for (const [id, record] of history) {
        if (!live.some(copy => copy.worktreeId === id && copy.eventsSize)) sources.push(record.activity);
        for (const [key, measurement] of record.requests) {
          mergeMeasurement(requests, session.provider, key, measurement);
        }
      }
      if (owner) {
        await readTokens(owner.session, live.map(copy => copy.worktree.path), requests);
        // A cold copy can identify an equivalent failure in a newer store.
        if (sources.length || live.some(copy => copy.eventsMtimeMs >= start)) {
          for (const copy of live) {
            if (copy.eventsSize) sources.push(activityRecords(copy.worktree.path, sessionId, end));
          }
        }
      }
      const native = aggregateUsage(requests.values(), start, end);
      const usage = await countActivity(sources, start, end);
      const lastActivity = Math.max(usage.lastActivity, native?.lastActivity ?? -Infinity);
      if (!Number.isFinite(lastActivity)) continue;
      rows.push({
        projectId: project, worktreeId: owner?.worktreeId ?? null,
        task: tasks.get(project + ":" + sessionId) ?? null,
        sessionId, title: owner?.session.title,
        provider: session.provider?.trim() || null, model: session.model?.trim() || null,
        tokens: native?.tokens ?? [], ...usage, lastActivity,
      });
    }
  }
  return rows.sort((a, b) => b.lastActivity - a.lastActivity);
}

async function collectCopies(project: string, trees: Worktree[]) {
  const copies = new Map<string, Copies>();
  function group(id: string): Copies {
    const entry = copies.get(id) ?? { live: [], history: new Map<string, UsageHistory>() };
    copies.set(id, entry);
    return entry;
  }
  for (const tree of trees) {
    for await (const session of sessionHeaders(tree.path)) {
      const info = await stat(eventsFilePath(tree.path, session.id)).catch(ignoreMissing);
      group(session.id).live.push({
        worktree: tree, worktreeId: tree.id, session,
        eventsSize: info?.isFile() ? info.size : 0, eventsMtimeMs: info?.mtimeMs ?? 0,
      });
    }
  }
  for await (const { worktreeId, record } of projectHistory(project)) {
    group(record.session.id).history.set(worktreeId, record);
  }
  return copies;
}
