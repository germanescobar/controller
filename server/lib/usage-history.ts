import { readdir } from "node:fs/promises";
import path from "node:path";
import { readJsonRegistry, validateArray, writeJsonRegistry } from "./json-registry.js";
import { assertSafeId, isSafeId, orchestratorHome, projectStoreDir } from "./paths.js";
import { providerLogs } from "./provider-logs.js";
import type { Measurement } from "./provider-usage.js";
import { readSessionHeader, type SessionHeader } from "./sessions.js";
import type { Worktree } from "./worktrees.js";
import { activityRecords, type ActivityRecord } from "./usage-activity.js";

export interface UsageHistory {
  session: Pick<SessionHeader, "id" | "model" | "provider" | "createdAt" | "lastActiveAt">;
  activity: ActivityRecord[];
  requests: [string, Measurement][];
}

/** Capture before checkout removal (Anita) and again before the Controller store is purged. */
export async function preserveUsage(tree: Worktree) {
  const file = historyFile(tree.projectId, tree.id);
  const records = new Map((await readHistory(file)).map(row => [row.session.id, row]));
  const readTokens = providerLogs(-Infinity, Infinity);
  for await (const header of sessionHeaders(tree.path)) {
    const { id, model, provider, createdAt, lastActiveAt } = header;
    const prior = records.get(id);
    const requests = new Map(prior?.requests);
    await readTokens(header, [tree.path], requests);
    const activity: ActivityRecord[] = [];
    for await (const record of activityRecords(tree.path, id, Infinity)) activity.push(record);
    if (!activity.length && !requests.size) continue;
    records.set(id, {
      session: { id, model, provider, createdAt, lastActiveAt },
      activity: activity.length ? activity : prior?.activity ?? [],
      requests: [...requests],
    });
  }
  if (records.size) await writeJsonRegistry(file, [...records.values()], { backup: false });
}

export async function* projectHistory(projectId: string) {
  const dir = historyDir(projectId);
  for (const name of await readdir(dir).catch(ignoreMissing) ?? []) {
    if (!name.endsWith(".json")) continue;
    const worktreeId = name.slice(0, -5);
    if (!isSafeId(worktreeId)) continue;
    for (const record of await readHistory(historyFile(projectId, worktreeId))) {
      yield { worktreeId, record };
    }
  }
}

export async function* sessionHeaders(treePath: string) {
  const dir = path.join(projectStoreDir(treePath), "sessions");
  for (const name of await readdir(dir).catch(ignoreMissing) ?? []) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -5);
    if (!isSafeId(id)) continue;
    const header = await readSessionHeader(treePath, id);
    if (header?.id === id) yield header;
  }
}

function historyDir(projectId: string) {
  assertSafeId(projectId);
  return path.join(orchestratorHome(), "usage", projectId);
}

function historyFile(projectId: string, worktreeId: string) {
  assertSafeId(worktreeId);
  return path.join(historyDir(projectId), worktreeId + ".json");
}

async function readHistory(file: string) {
  const { value } = await readJsonRegistry<UsageHistory[]>(file, {
    defaultValue: [], validate: validateArray<UsageHistory>,
  });
  return value;
}

export function ignoreMissing(error: NodeJS.ErrnoException) {
  if (error.code !== "ENOENT") throw error;
  return undefined;
}
