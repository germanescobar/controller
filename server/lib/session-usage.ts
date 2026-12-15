import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { sharedDedupeUserMessageEvents } from "../../shared/events-dedupe.js";
import type { SessionUsage } from "../../shared/session-usage.js";
import { readJsonRegistry, validateArray } from "./json-registry.js";
import { isSafeId, projectStoreDir, worktreesRegistryFile } from "./paths.js";
import { providerLogs } from "./provider-logs.js";
import { getProjectIds } from "./projects.js";
import { pickOwner } from "./session-collision.js";
import { eventsFilePath, readSessionHeader, type AgentEvent, type SessionHeader } from "./sessions.js";
import type { Worktree } from "./worktrees.js";

interface Candidate {
  worktree: Worktree;
  worktreeId: string;
  session: SessionHeader;
  eventsSize: number;
  eventsMtimeMs: number;
}

/** Only read registered stores. getProjectWorktrees can create a main worktree. */
export async function sessionUsage(start: number, end: number, projectId?: string): Promise<SessionUsage[]> {
  const projects = new Set(await getProjectIds());
  const file = worktreesRegistryFile();
  const { value: worktrees } = await readJsonRegistry<Worktree[]>(file, {
    defaultValue: [], backup: file + ".bak", validate: validateArray<Worktree>,
  });
  const copies = new Map<string, Candidate[]>();
  for (const worktree of worktrees) {
    if (!projects.has(worktree.projectId) || (projectId && worktree.projectId !== projectId)) continue;
    const dir = path.join(projectStoreDir(worktree.path), "sessions");
    const files = await readdir(dir).catch(ignoreMissing);
    for (const name of files ?? []) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -5);
      if (!isSafeId(id)) continue;
      const session = await readSessionHeader(worktree.path, id);
      if (session?.id !== id) continue;
      const info = await stat(eventsFilePath(worktree.path, id)).catch(ignoreMissing);
      const group = copies.get(id) ?? [];
      group.push({
        worktree, worktreeId: worktree.id, session,
        eventsSize: info?.isFile() ? info.size : 0,
        eventsMtimeMs: info?.mtimeMs ?? 0,
      });
      copies.set(id, group);
    }
  }

  const rows: SessionUsage[] = [];
  const readTokens = providerLogs(start, end);
  for (const group of copies.values()) {
    if (group.every(copy => Date.parse(copy.session.createdAt) >= end)) continue;
    const { worktree, session } = pickOwner(group);
    // Native measurements can arrive after the last Controller event or
    // survive independently of that file. Prune each source separately.
    const native = await readTokens(session, group.map(copy => copy.worktree.path));
    const usage = await countActivity(group, start, end);
    const lastActivity = Math.max(usage.lastActivity, native?.lastActivity ?? -Infinity);
    if (!Number.isFinite(lastActivity)) continue;
    rows.push({
      projectId: worktree.projectId, worktreeId: worktree.id, worktreeName: worktree.name,
      sessionId: session.id, title: session.title,
      provider: session.provider?.trim() || null, model: session.model?.trim() || null,
      tokens: native?.tokens ?? [],
      ...usage, lastActivity,
    });
  }
  return rows.sort((a, b) => b.lastActivity - a.lastActivity);
}

function ignoreMissing(error: NodeJS.ErrnoException) {
  if (error.code !== "ENOENT") throw error;
  return undefined;
}

async function countActivity(group: Candidate[], start: number, end: number) {
  const seen = new Set<string>();
  const failuresByKey = new Map<string, Failure>();
  const distinctFailures = new Set<Failure>();
  let lastActivity = -Infinity;
  let prompts = 0;
  let toolCalls = 0;
  let failures = 0;
  // A cold copy can identify an equivalent failure in a newer store.
  if (group.every(copy => copy.eventsMtimeMs < start)) return { lastActivity, prompts, toolCalls, failures };
  for (const { worktree, session, eventsSize } of group) {
    if (!eventsSize || Date.parse(session.createdAt) >= end) continue;
    const file = eventsFilePath(worktree.path, session.id);
    let previousFailure: { event: AgentEvent; failure: Failure } | undefined;
    try {
      for await (const { event, time } of normalizedEvents(file, session.id, end)) {
        if (isFailure(event)) {
          const adjacent = previousFailure && sameFailure(previousFailure.event, event)
            ? previousFailure.failure : undefined;
          const failure = recordFailure(event, time, failuresByKey, distinctFailures, adjacent);
          previousFailure = { event, failure };
          continue;
        }
        previousFailure = undefined;
        if (time < start || (event.id && seen.has(event.id))) continue;
        if (event.id) seen.add(event.id);
        lastActivity = Math.max(lastActivity, time);
        if (event.type === "user_message") prompts++;
        if (event.type === "tool_call") toolCalls++;
      }
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      ignoreMissing(error);
    }
  }
  for (const { earliest } of distinctFailures) {
    if (earliest < start) continue;
    failures++;
    lastActivity = Math.max(lastActivity, earliest);
  }
  return { lastActivity, prompts, toolCalls, failures };
}

// Resolve adjacent echoes within each store before merging shared event IDs.
// Otherwise a skipped common prefix can leave an orphan echo in a later copy.
async function* normalizedEvents(file: string, id: string, end: number) {
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  let previous: AgentEvent | undefined;
  for await (const line of lines) {
    let event: AgentEvent;
    try {
      event = JSON.parse(line);
    } catch {
      continue; // A concurrent append may leave a partial line.
    }
    // Branches retain the original sessionId on copied history.
    if (!event?.type || (event.sessionId && event.sessionId !== id)) continue;
    const time = Date.parse(event.timestamp);
    if (!Number.isFinite(time) || time >= end) continue;
    event.data ??= {};

    // Normalize before the lower bound so an echo across midnight stays
    // attributed to the first event.
    if (event.type === "user_message" && previous?.type === "user_message") {
      const turns = sharedDedupeUserMessageEvents([previous, event]);
      if (turns.length === 1) {
        previous = turns[0];
        continue;
      }
    }
    previous = event;
    yield { event, time };
  }
}

interface Failure {
  earliest: number;
  keys: Set<string>;
}

// A queue record can link a submission ID to a verification ID. Merge
// both identities even when their separate records were visited first.
function recordFailure(
  event: AgentEvent,
  time: number,
  byKey: Map<string, Failure>,
  distinct: Set<Failure>,
  adjacent?: Failure
): Failure {
  const keys = event.id ? ["event:" + event.id] : [];
  for (const key of ["verificationId", "submissionId"]) {
    const value = event.data[key];
    if (typeof value === "string" && value) keys.push(key + ":" + value);
  }
  const failure = adjacent ?? { earliest: time, keys: new Set<string>() };
  failure.earliest = Math.min(failure.earliest, time);
  for (const key of keys) {
    const match = byKey.get(key);
    if (match && match !== failure) {
      failure.earliest = Math.min(failure.earliest, match.earliest);
      for (const alias of match.keys) failure.keys.add(alias);
      distinct.delete(match);
    }
    failure.keys.add(key);
  }
  for (const key of failure.keys) byKey.set(key, failure);
  distinct.add(failure);
  return failure;
}

function isFailure(event: AgentEvent) {
  return event.type === "run.failed" || event.type === "error";
}

function sameFailure(a: AgentEvent, b: AgentEvent) {
  for (const key of ["verificationId", "submissionId"]) {
    if (a.data[key] && b.data[key]) return a.data[key] === b.data[key];
  }
  // Older paired error/run.failed records can lack correlation IDs.
  const message = a.data.error ?? a.data.text;
  return a.type !== b.type && !!message && message === (b.data.error ?? b.data.text);
}
