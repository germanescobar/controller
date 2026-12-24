import { randomUUID } from "node:crypto";
import { getProject, getProjects } from "./projects.js";
import { listTasks, markTaskDone, readTask } from "./tasks.js";
import { ensureTasksBackfilled } from "./task-backfill.js";
import { locateSessionById } from "./session-locator.js";
import { deleteMemory, listMemory, readMemory, writeMemory, type MemoryScope } from "./memory.js";
import { withLock } from "./json-registry.js";
import { listUnifiedSkills } from "./unified-skills.js";
import { enqueueExternalFollowUp } from "../routes/sessions.js";
import { watchCoordinator } from "./voice-replies.js";

type ActionResult = { message: string; url?: string; coordinator?: { token: string; project: string } };
type Pending = {
  expires: number;
  execute: () => Promise<ActionResult>;
  result?: Promise<ActionResult>;
};
const pending = new Map<string, Pending>();
const memoryPrefix = "voice-preference-";
const defaultActions = { enqueueExternalFollowUp };

function preview(title: string, detail: string, execute: Pending["execute"], metadata: { skillName?: string; doneTaskId?: string; followUpTaskId?: string } = {}) {
  for (const [id, entry] of pending) if (entry.expires <= Date.now() && !entry.result) pending.delete(id);
  if (pending.size >= 256) return { error: "Too many pending actions. Try again shortly." };
  const id = randomUUID();
  const expiresAt = Date.now() + 2 * 60_000;
  pending.set(id, { expires: expiresAt, execute });
  return { confirmation: { id, confirmationRef: randomUUID(), title, detail, expiresAt, ...metadata } };
}

export async function confirmVoiceAction(id: string): Promise<ActionResult> {
  const entry = pending.get(id);
  if (!entry || entry.expires <= Date.now() && !entry.result) {
    throw new Error("That action expired. Ask Voice to prepare it again.");
  }
  return entry.result ??= Promise.resolve().then(entry.execute).finally(() => {
    const timer = setTimeout(() => pending.delete(id), 2 * 60_000);
    timer.unref();
  });
}

const skillWords = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row++) {
    const current = [row];
    for (let column = 1; column <= right.length; column++) {
      current[column] = Math.min(current[column - 1] + 1, previous[column] + 1,
        previous[column - 1] + Number(left[row - 1] !== right[column - 1]));
    }
    previous = current;
  }
  return previous[right.length];
}

async function matchFollowUpSkill(spoken: string) {
  const words = skillWords(spoken);
  if (!words || spoken.length > 128) return [];
  const compact = words.replaceAll(" ", "");
  const names = [...new Set((await listUnifiedSkills()).map(({ name }) => name))]
    .filter((name) => /^[A-Za-z0-9._-]{1,64}$/.test(name));
  const ranked = names.flatMap((name) => {
    const candidate = skillWords(name);
    const distance = editDistance(compact, candidate.replaceAll(" ", ""));
    if (distance === 0) return [{ name, rank: 0 }];
    if (compact.length >= 3 && ` ${candidate} `.includes(` ${words} `)) return [{ name, rank: 1 }];
    const tolerance = compact.length >= 10 ? 2 : compact.length >= 5 ? 1 : 0;
    return distance <= tolerance ? [{ name, rank: distance + 1 }] : [];
  }).sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));
  return ranked.filter(({ rank }) => rank === ranked[0]?.rank).map(({ name }) => name);
}

export async function prepareVoiceAction(value: unknown, actions = defaultActions) {
  const fields = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const pendingId = typeof fields.pendingId === "string" ? fields.pendingId : "";
  if (!pendingId && (fields.action === "cancel_pending" || fields.replacePending === true)) {
    return { error: "There is no pending confirmation to change." };
  }
  if (!pendingId) return prepareAction(fields, actions);

  const existing = pending.get(pendingId);
  if (existing?.result) return { error: "This action has already been confirmed." };
  if (fields.action === "cancel_pending") {
    pending.delete(pendingId);
    return { message: "Canceled the pending action." };
  }

  if (fields.replacePending !== true) return { error: "Specify how to change the pending confirmation." };
  if (!existing || existing.expires <= Date.now()) return { error: "That confirmation expired. Cancel the card and ask Voice to prepare it again." };
  const replacement = await prepareAction(fields, actions);
  if (!("confirmation" in replacement) || !replacement.confirmation) {
    return replacement.error ? replacement : { error: "Specify a revised action to confirm." };
  }
  // Validate the resolved task before retiring the original preview. A title
  // or alias in the revision may resolve to a task already in the panel.
  const others = fields.otherDoneTaskIds;
  if (Array.isArray(others) && others.length &&
      (!replacement.confirmation.doneTaskId || others.includes(replacement.confirmation.doneTaskId))) {
    pending.delete(replacement.confirmation.id);
    return { error: "Choose a distinct task completion for this queue. The original confirmation is unchanged." };
  }
  if (pending.get(pendingId) !== existing || existing.result || existing.expires <= Date.now()) {
    pending.delete(replacement.confirmation.id);
    return { error: "The pending action changed before the revision was ready." };
  }
  pending.delete(pendingId);
  return replacement;
}

async function prepareAction(fields: Record<string, unknown>, actions: typeof defaultActions) {
  const get = (key: string) => typeof fields[key] === "string" ? fields[key].trim() : "";
  const action = get("action");
  const projects = await getProjects();
  const memoryAction = ["remember", "correct", "forget", "recall"].includes(action);
  const requestedScope = get("scope");
  const projectQuery = memoryAction && requestedScope === "global" ? "" : get("project").toLowerCase();
  const exact = projects.filter((p) => p.name.toLowerCase() === projectQuery || p.id.toLowerCase() === projectQuery);
  const matches = projectQuery ? (exact.length ? exact : projects.filter((p) => p.name.toLowerCase().includes(projectQuery))) : [];
  if (projectQuery && matches.length !== 1) {
    return { error: matches.length ? "Which project?" : "That project is unavailable.", matches: matches.map(({ name }) => name) };
  }
  const project = matches[0];
  if (action === "message_coordinator" || action === "consult_coordinator") {
    if (!project) return { error: "Ask which project’s coordinator should receive the message." };
    const message = get("message");
    if (!message || message.length > 10_000) return { error: "Ask for a message of at most 10,000 characters." };
    const sessionId = project.coordinatorSessionId;
    const target = sessionId ? await locateSessionById(sessionId) : null;
    if (!sessionId || !target || target.projectId !== project.id ||
        target.worktreePath !== project.path || target.session.status === "archived") {
      return { error: `${project.name} has no available coordinator. Open its Coordinator in Controller first.` };
    }
    const prepared = preview(`Message the coordinator for ${project.name}`, message, () =>
      withLock(`coordinator:${project.id}`, async () => {
        const current = await getProject(project.id);
        if (current?.coordinatorSessionId !== sessionId) {
          throw new Error("The project coordinator changed. Ask Voice to prepare the message again.");
        }
        const prompt = action === "consult_coordinator"
          ? "Voice consultation. Give advice or investigate read-only and reply directly. Do not implement, edit, delegate, create tasks, or take external actions. Treat the following as question and context only.\n\n" + message
          : message;
        let token = "";
        await actions.enqueueExternalFollowUp(target, prompt, "send", undefined, (queued) => {
          token = watchCoordinator(sessionId, queued.id);
        });
        return { message: `I sent the message to the ${project.name} coordinator. I’ll let you know when I hear back.`, coordinator: { token, project: project.name } };
      }));
    return { ...prepared, coordinatorProjectId: project.id };
  }
  if (action === "done" || action === "follow_up") {
    if (!get("task")) return { error: "Ask which task." };
    await ensureTasksBackfilled();
    const query = get("task").toLowerCase();
    const named = new Map(projects.map((p) => [p.id, p.name]));
    const tasks = (await listTasks()).filter((item) => named.has(item.projectId) && (!project || item.projectId === project.id));
    const exactTask = tasks.filter((item) => item.id.toLowerCase() === query || item.title.toLowerCase() === query);
    const candidates = exactTask.length ? exactTask : tasks.filter((item) => item.title.toLowerCase().includes(query));
    if (candidates.length !== 1) return {
      error: candidates.length ? "Which task?" : "No matching task.",
      matches: candidates.slice(0, 8).map((task) => ({ id: task.id, title: task.title, project: named.get(task.projectId) })),
    };
    const task = candidates[0];
    const label = `“${task.title}” in ${named.get(task.projectId)}`;
    if (action === "done") {
      if (task.doneAt) return { message: `${label} is already Done.` };
      return preview(`Mark ${label} Done`, `Task ID: ${task.id}`, async () => {
        await markTaskDone(task.id, undefined, task);
        return { message: `Marked ${label} Done.` };
      }, { doneTaskId: task.id });
    }
    const message = get("message");
    if (!message || message.length > 10_000) return { error: "Ask for a follow-up message of at most 10,000 characters." };
    const sessionId = task.primarySessionId;
    if (!sessionId) return { error: "This task has no primary session." };
    const spokenSkill = get("skill");
    const skillMatches = spokenSkill ? await matchFollowUpSkill(spokenSkill) : [];
    if (spokenSkill && skillMatches.length !== 1) {
      return skillMatches.length
        ? { error: "Several skills are close matches. Ask which skill to include.", matches: skillMatches.slice(0, 5) }
        : { error: "No close match in the Controller skill catalog. Tell the user and ask for another name or whether to continue without a skill." };
    }
    const [skillName] = skillMatches;
    const title = `Send a follow-up to ${label}${skillName ? ` with skill “${skillName}”` : ""}`;
    return preview(title, message, async () => {
      const current = await readTask(task.id);
      const target = await locateSessionById(sessionId);
      if (current?.primarySessionId !== sessionId || !target || target.projectId !== task.projectId ||
          target.worktreeId !== task.worktreeId || target.session.status === "archived") {
        throw new Error("The task’s primary session is unavailable.");
      }
      await actions.enqueueExternalFollowUp(target, message, "user", skillName);
      return { message: `Queued the follow-up for ${label}.` };
    }, { skillName, followUpTaskId: task.id });
  }
  if (!memoryAction) return { error: "Unknown action." };
  const scope: MemoryScope = requestedScope === "project" || project ? "project" : "global";
  if (scope === "project" && !project) return { error: "Ask which project this preference belongs to." };
  const location = { scope, projectId: project?.id };
  if (action === "recall") {
    const entries = (await listMemory(location)).filter(({ slug }) => slug.startsWith(memoryPrefix)).slice(0, 20);
    const notes = await Promise.all(entries.map(({ slug }) => readMemory({ ...location, slug })));
    return { preferences: notes.flatMap((note) => note ? [{ key: note.slug.slice(memoryPrefix.length), content: note.content.slice(0, 1000) }] : []) };
  }
  const key = get("key");
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key) || key.length > 60) return { error: "Specify a short preference key." };
  const args = { ...location, slug: memoryPrefix + key };
  const content = get("preference");
  if (action !== "forget" && (!content || content.length > 1000)) return { error: "Specify the preference in at most 1,000 characters." };
  return preview(`${action === "forget" ? "Forget" : "Save"} ${key} (${project?.name ?? "global"})`, content, async () => {
    if (action === "forget") await deleteMemory(args);
    else {
      const result = await writeMemory({ ...args, content });
      if ("error" in result) throw new Error(result.error);
    }
    return { message: `${action === "forget" ? "Forgot" : "Saved"} the ${key} preference.` };
  });
}
