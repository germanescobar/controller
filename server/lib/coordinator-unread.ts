import fs from "node:fs/promises";
import path from "node:path";
import { lock } from "proper-lockfile";
import { emitProjectEvent } from "./events.js";
import { readJsonRegistry, writeJsonRegistry } from "./json-registry.js";
import { projectStoreDir } from "./paths.js";
import type { Project } from "./projects.js";
import { getSessionRuntime } from "./session-runtime.js";
import { eventsFilePath, getEvents, readSessionHeader, type AgentEvent } from "./sessions.js";

const latestByFile = new Map<string, { size: number; mtime: number; id?: string }>();

function seenFile(project: Project): string {
  return path.join(projectStoreDir(project.path), "coordinator-seen.json");
}

const isMessage = (event: AgentEvent) => event.type === "assistant_response";

async function latestMessage(projectPath: string, sessionId: string): Promise<string | undefined> {
  const file = eventsFilePath(projectPath, sessionId);
  const stat = await fs.stat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!stat) return;
  const cached = latestByFile.get(file);
  if (cached && cached.size === stat.size && cached.mtime === stat.mtimeMs) return cached.id;
  const id = (await getEvents(projectPath, sessionId)).reverse().find(isMessage)?.id;
  latestByFile.set(file, { size: stat.size, mtime: stat.mtimeMs, id });
  return id;
}

export async function coordinatorActivity(project: Project) {
  const sessionId = project.coordinatorSessionId;
  if (!sessionId) return {};
  const [session, latest, { value: seen }] = await Promise.all([
    readSessionHeader(project.path, sessionId),
    latestMessage(project.path, sessionId),
    readJsonRegistry<Record<string, string>>(seenFile(project), { defaultValue: {} }),
  ]);
  return {
    coordinatorRunning: session?.status !== "archived" && getSessionRuntime(sessionId).active,
    coordinatorProvider: session?.status === "archived" ? undefined : session?.provider,
    coordinatorLatestMessageId: latest,
    coordinatorUnread: !!latest && latest !== seen[sessionId],
  };
}

/** Advance only to a message the client actually rendered, even across server processes. */
export async function markCoordinatorSeen(project: Project, sessionId: string, eventId: string): Promise<void> {
  if (project.coordinatorSessionId !== sessionId) return;
  const file = seenFile(project);
  const directory = path.dirname(file);
  await fs.mkdir(directory, { recursive: true });
  const lockTarget = path.join(await fs.realpath(directory), path.basename(file));
  const release = await lock(lockTarget, {
    realpath: false,
    stale: 30_000,
    update: 5_000,
    retries: { retries: 50, minTimeout: 20, maxTimeout: 100 },
  });
  try {
    const { value: seen } = await readJsonRegistry<Record<string, string>>(file, { defaultValue: {} });
    if (seen[sessionId] === eventId) return;
    const events = await getEvents(project.path, sessionId);
    const next = events.findIndex((event) => event.id === eventId && isMessage(event));
    if (next <= events.findIndex((event) => event.id === seen[sessionId])) return;
    await writeJsonRegistry(file, { ...seen, [sessionId]: eventId });
  } finally {
    await release();
  }
  emitProjectEvent({ type: "coordinator_activity", projectId: project.id });
}
