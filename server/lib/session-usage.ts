import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { sharedDedupeUserMessageEvents } from "../../shared/events-dedupe.js";
import type { SessionUsage } from "../../shared/session-usage.js";
import { readJsonRegistry, validateArray } from "./json-registry.js";
import { isSafeId, projectStoreDir, worktreesRegistryFile } from "./paths.js";
import { getProjectIds } from "./projects.js";
import { pickOwner } from "./session-collision.js";
import { eventsFilePath, readSessionHeader, type AgentEvent, type SessionHeader } from "./sessions.js";
import type { Worktree } from "./worktrees.js";

interface Candidate {
  worktree: Worktree;
  worktreeId: string;
  session: SessionHeader;
  eventsSize: number;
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
    const dir = path.join(projectStoreDir(worktree.path), "events");
    const files = await readdir(dir).catch(ignoreMissing);
    for (const name of files ?? []) {
      if (!name.endsWith(".jsonl")) continue;
      const id = name.slice(0, -6);
      if (!isSafeId(id)) continue;
      const info = await stat(eventsFilePath(worktree.path, id)).catch(ignoreMissing);
      // Event files are append-only. Retire cold stores before parsing
      // potentially large session JSON. lastActiveAt may lag the events.
      if (!info?.isFile() || !info.size || info.mtimeMs < start) continue;
      const session = await readSessionHeader(worktree.path, id);
      if (session?.id !== id) continue;
      const candidate = { worktree, worktreeId: worktree.id, session, eventsSize: info.size };
      const group = copies.get(id) ?? [];
      group.push(candidate);
      copies.set(id, group);
    }
  }

  const rows: SessionUsage[] = [];
  for (const group of copies.values()) {
    const usage = await countActivity(group, start, end);
    if (!usage) continue;
    // Ownership determines metadata and navigation only. A non-owner can
    // contain events that never reached the preferred store.
    const { worktree, session } = pickOwner(group);
    rows.push({
      projectId: worktree.projectId, worktreeId: worktree.id, worktreeName: worktree.name,
      sessionId: session.id, title: session.title,
      provider: session.provider?.trim() || null, model: session.model?.trim() || null,
      ...usage,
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
  const failedSubmissions = new Set<string>();
  let lastActivity = -Infinity;
  let prompts = 0;
  let toolCalls = 0;
  let failures = 0;
  for (const { worktree, session } of group) {
    if (Date.parse(session.createdAt) >= end) continue;
    const file = eventsFilePath(worktree.path, session.id);
    try {
      for await (const { event, time } of normalizedEvents(file, session.id, end)) {
        if (event.id && seen.has(event.id)) continue;
        if (event.id) seen.add(event.id);
        if (isFailure(event)) {
          const keys = ["verificationId", "submissionId"]
            .filter(key => typeof event.data[key] === "string" && event.data[key])
            .map(key => key + ":" + event.data[key]);
          if (keys.some(key => failedSubmissions.has(key))) continue;
          for (const key of keys) failedSubmissions.add(key);
        }
        if (time < start) continue;
        lastActivity = Math.max(lastActivity, time);
        if (event.type === "user_message") prompts++;
        if (event.type === "tool_call") toolCalls++;
        if (isFailure(event)) failures++;
      }
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      ignoreMissing(error);
    }
  }
  return lastActivity === -Infinity ? null : { lastActivity, prompts, toolCalls, failures };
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
    if (isFailure(event) && previous && isFailure(previous) && sameFailure(previous, event)) continue;
    previous = event;
    yield { event, time };
  }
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
