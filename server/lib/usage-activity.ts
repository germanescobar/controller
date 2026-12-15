import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { sharedDedupeUserMessageEvents } from "../../shared/events-dedupe.js";
import { eventsFilePath, type AgentEvent } from "./sessions.js";

export interface ActivityRecord {
  time: number;
  id: string;
  kind: "prompt" | "tool" | "failure" | "other";
  keys?: string[];
  adjacent?: boolean;
}

export type ActivitySource = ActivityRecord[] | AsyncIterable<ActivityRecord>;

export async function countActivity(sources: ActivitySource[], start: number, end: number) {
  const seen = new Set<string>();
  const failuresByKey = new Map<string, Failure>();
  const distinctFailures = new Set<Failure>();
  let lastActivity = -Infinity;
  let prompts = 0;
  let toolCalls = 0;
  let failures = 0;
  for (const records of sources) {
    let previous: Failure | undefined;
    for await (const record of records) {
      const { time, id, kind } = record;
      if (time >= end) continue;
      if (kind === "failure") {
        previous = recordFailure(record.keys ?? [], time, failuresByKey, distinctFailures,
          record.adjacent ? previous : undefined);
        continue;
      }
      previous = undefined;
      if (time < start || (id && seen.has(id))) continue;
      if (id) seen.add(id);
      lastActivity = Math.max(lastActivity, time);
      if (kind === "prompt") prompts++;
      if (kind === "tool") toolCalls++;
    }
  }
  for (const { earliest } of distinctFailures) {
    if (earliest < start) continue;
    failures++;
    lastActivity = Math.max(lastActivity, earliest);
  }
  return { lastActivity, prompts, toolCalls, failures };
}

// Reduce events before persistence. No message, error or tool payloads leave this reader.
export async function* activityRecords(tree: string, id: string, end: number): AsyncGenerator<ActivityRecord> {
  let previous: AgentEvent | undefined;
  try {
    for await (const { event, time } of normalizedEvents(eventsFilePath(tree, id), id, end)) {
      if (isFailure(event)) {
        yield { id: event.id, time, kind: "failure", keys: failureKeys(event),
          adjacent: previous && sameFailure(previous, event) };
        previous = event;
      } else {
        previous = undefined;
        const kind = event.type === "user_message" ? "prompt" : event.type === "tool_call" ? "tool" : "other";
        yield { id: event.id, time, kind };
      }
    }
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
}

function failureKeys(event: AgentEvent) {
  const keys = event.id ? ["event:" + event.id] : [];
  for (const key of ["verificationId", "submissionId"]) {
    const value = event.data[key];
    if (typeof value === "string" && value) keys.push(key + ":" + value);
  }
  return keys;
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
  keys: string[],
  time: number,
  byKey: Map<string, Failure>,
  distinct: Set<Failure>,
  adjacent?: Failure
): Failure {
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
