import {
  fetchAllSchedules, fetchEventsPage, fetchProjects, fetchProjectSessionSummaries, fetchRuntimeSnapshot,
  fetchTasks, fetchUnifiedSkill, fetchUnifiedSkills, type AgentEvent,
} from "../api";
import { TAIL_DEDUPE_OVERLAP } from "../../../shared/events-pagination";
import { sharedDedupeUserMessageEvents } from "../../../shared/events-dedupe";
import { buildTaskQueue, type TaskView } from "../../../shared/tasks";
import { voiceExcerpt, voiceSessionRole, voicePr, type CoordinatorReply, type VoiceTaskState } from "../../../shared/voice";

interface LookupArgs {
  kind?: unknown;
  project?: unknown;
  query?: unknown;
  status?: unknown;
  offset?: unknown;
  cursor?: unknown;
  detail?: unknown;
  worktreeId?: unknown;
  before?: unknown;
}

const normalized = (value: unknown) => typeof value === "string" ? value.trim().toLowerCase() : "";

export type LookupContinuations = Map<string, { scope: string; ids: string[] }>;

function saveContinuation(continuations: LookupContinuations, scope: string, ids: string[]): string {
  const cursor = crypto.randomUUID();
  if (continuations.size >= 16) continuations.delete(continuations.keys().next().value!);
  continuations.set(cursor, { scope, ids });
  return cursor;
}

export async function lookupController(args: LookupArgs, continuations: LookupContinuations = new Map()): Promise<unknown> {
  const { kind } = args;
  if (kind !== "projects" && kind !== "tasks" && kind !== "sessions" && kind !== "brief" && kind !== "closures" && kind !== "skills" && kind !== "schedules" && kind !== "transcript") {
    return { error: "Choose brief, closures, projects, tasks, sessions, transcript, skills or schedules." };
  }
  const projectQuery = normalized(args.project);
  const query = normalized(args.query);
  const status = normalized(args.status);
  const worktreeFilter = normalized(args.worktreeId);
  if (kind === "transcript" && !query) return { error: "Ask which session the user wants to read." };
  const offset = typeof args.offset === "number" && Number.isSafeInteger(args.offset) && args.offset > 0
    ? args.offset : 0;
  const matches = (id: string, text: string) =>
    !query || id.toLowerCase() === query || text.toLowerCase().includes(query);
  const page = <T,>(records: T[], size = 15) => ({
    total: records.length,
    records: records.slice(offset, offset + size),
    nextOffset: records.length > offset + size ? offset + size : undefined,
  });
  const detail = args.detail === true;
  if ((kind === "skills" || kind === "schedules") && detail && !query) {
    return { error: "Ask which specific skill or schedule to retrieve." };
  }
  if (kind === "skills") {
    const skills = await fetchUnifiedSkills();
    const exact = skills.filter(({ name }) => normalized(name) === query);
    const candidates = exact.length ? exact : skills.filter(({ name, description }) => matches(name, `${name} ${description}`));
    const records = candidates.map(({ name, description }) => ({ name, description: description.slice(0, 400) }));
    if (!detail || candidates.length !== 1) return { scope: "Controller skill catalog", ...page(records) };
    const skill = await fetchUnifiedSkill(candidates[0].name);
    return { scope: "Controller skill catalog", ...records[0], ...contentPage("body", skill.body, offset) };
  }

  const projects = await fetchProjects();
  const exact = projects.filter((p) => p.id.toLowerCase() === projectQuery || p.name.toLowerCase() === projectQuery);
  const scope = projectQuery
    ? (exact.length ? exact : projects.filter((p) => p.name.toLowerCase().includes(projectQuery)))
    : projects;
  if (projectQuery && scope.length !== 1) {
    return {
      error: scope.length ? "Multiple projects match. Ask which project." : "No matching project.",
      projects: scope.map(({ id, name }) => ({ id, name })),
    };
  }
  const names = new Map(scope.map(({ id, name }) => [id, name]));
  if (kind === "schedules") {
    if (status && status !== "enabled" && status !== "disabled") {
      return { error: "Schedules can be filtered by enabled or disabled." };
    }
    const { schedules, failedProjectIds } = await fetchAllSchedules(status !== "enabled", scope);
    const eligible = schedules.filter((schedule) =>
      names.has(schedule.projectId) && (!status || schedule.enabled === (status === "enabled")));
    const exactSchedules = eligible.filter(({ id }) => normalized(id) === query);
    const candidates = (exactSchedules.length ? exactSchedules : eligible.filter(({ id, prompt }) => matches(id, prompt)))
      .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.nextRunAt.localeCompare(b.nextRunAt));
    const records = candidates.map((schedule) => ({
      id: schedule.id, project: schedule.projectName, promptPreview: schedule.prompt.slice(0, 180),
      enabled: schedule.enabled, cron: schedule.cron, timezone: schedule.timezone,
      runAt: schedule.runAt, nextRunAt: schedule.enabled ? schedule.nextRunAt : null,
      lastRunAt: schedule.lastRunAt, hasLastError: Boolean(schedule.lastError),
    }));
    const unavailableProjects = failedProjectIds.map((id) => names.get(id));
    if (!detail || candidates.length !== 1 || (unavailableProjects.length > 0 && exactSchedules.length === 0)) {
      return { ...page(records), unavailableProjects };
    }
    return { ...records[0], ...contentPage("prompt", candidates[0].prompt, offset), unavailableProjects };
  }
  if (kind === "projects") {
    return page(scope.filter((p) => matches(p.id, p.name)).map(({ id, name }) => ({ id, name })));
  }
  if (kind === "brief" || kind === "closures") {
    const tasks = (await fetchTasks({
      done: false,
      projectId: scope.length === 1 ? scope[0].id : undefined,
    })).filter((task) => names.has(task.projectId) && !task.doneAt && task.status !== "done");
    return kind === "brief" ? buildBrief(tasks, names, status === "in_review", args.cursor, continuations) : buildClosures(tasks, names);
  }
  if (kind === "tasks") {
    const tasks = await fetchTasks(scope.length === 1 ? { projectId: scope[0].id } : {});
    return page(tasks.flatMap((task) => {
      const project = names.get(task.projectId);
      const verifiedReady = !task.doneAt && task.verification?.stage === "approved";
      if (!project || !matches(task.id, task.title)) return [];
      if (status && (status === "verified_ready" ? !verifiedReady : status !== task.status)) return [];
      return [{
        id: task.id, project, title: task.title, status: task.status, verifiedReady,
        primarySessionId: task.primarySessionId, worktreeId: task.worktreeId,
        description: task.description.slice(0, query ? 1200 : 200),
        doneAt: task.doneAt, pr: voicePr(task), prUrl: task.prUrl, prState: task.pr?.state, latestActivityAt: task.latestActivityAt,
      }];
    }).sort((a, b) => b.latestActivityAt.localeCompare(a.latestActivityAt)));
  }

  const runtimes = await fetchRuntimeSnapshot().catch(() => null);
  const active = new Map(runtimes?.sessions.map((session) => [session.sessionId, session]));
  const results = await Promise.allSettled(scope.map(async ({ id, name }) => {
    const worktrees = await fetchProjectSessionSummaries(id, { includeRemoved: true });
    return Object.entries(worktrees).flatMap(([worktreeId, sessions]) => sessions.map((session) => {
      const runtime = active.get(session.id);
      const sameWorktree = runtime && (!runtime.worktreeId || runtime.worktreeId === worktreeId)
        && (!runtime.projectId || runtime.projectId === id);
      return {
        id: session.id, project: name, projectId: id, worktreeId, title: session.title ?? "Untitled session",
        status: sameWorktree && runtime.awaitingInput ? "needs_attention"
          : sameWorktree && runtime.active ? "running" : session.status,
        provider: session.provider, lastActiveAt: session.lastActiveAt,
      };
    }));
  }));
  const records = results.flatMap((result) => result.status === "fulfilled" ? result.value : [])
    .filter((session) => matches(session.id, session.title) &&
      (!worktreeFilter || normalized(session.worktreeId) === worktreeFilter) &&
      (kind === "transcript" || !status || status === session.status))
    .sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt));
  const unavailableProjects = scope.filter((_, i) => results[i].status === "rejected").map((p) => p.name);
  if (kind === "transcript") {
    const exactIds = records.filter(({ id }) => normalized(id) === query);
    const exactTitles = records.filter(({ title }) => normalized(title) === query);
    const candidates = exactIds.length ? exactIds : exactTitles.length ? exactTitles : records;
    if (candidates.length !== 1 || (unavailableProjects.length && !exactIds.length)) {
      const error = unavailableProjects.length && !exactIds.length
        ? "Some projects could not be searched. Ask for the session’s project or ID."
        : candidates.length ? "Ask which session the user means." : "No matching session.";
      return { error, ...page(candidates), unavailableProjects };
    }
    const session = candidates[0];
    const before = typeof args.before === "string" && args.before ? args.before : undefined;
    return { session, ...await voiceTranscript(session, before), unavailableProjects };
  }
  const sessionScope = JSON.stringify(["sessions", projectQuery, query, status, worktreeFilter]);
  const previous = typeof args.cursor === "string" ? continuations.get(args.cursor) : undefined;
  if ((args.cursor !== undefined && previous?.scope !== sessionScope) || offset > 0) {
    return { error: "That session listing has expired or its scope changed. Ask whether to start a fresh list." };
  }
  const sessionKey = ({ projectId, worktreeId, id }: typeof records[number]) =>
    JSON.stringify([projectId, worktreeId, id]);
  const seen = new Set(previous?.ids);
  const unmentioned = records.filter((session) => !seen.has(sessionKey(session)));
  const current = unmentioned.slice(0, 3);
  const remainingCount = unmentioned.length - current.length;
  return {
    total: records.length,
    records: current,
    remainingCount,
    nextCursor: remainingCount
      ? saveContinuation(continuations, sessionScope, [...seen, ...current.map(sessionKey)])
      : undefined,
    liveRuntimeAvailable: runtimes !== null,
    unavailableProjects,
  };
}

async function voiceTranscript(session: { id: string; projectId: string; worktreeId: string }, before?: string) {
  const limit = 48;
  const maxMessages = 8;
  const messages: Array<{ role: "user" | "assistant"; text: string; timestamp: string; clipped: boolean }> = [];
  let overlap: AgentEvent[] = [];
  let nextBefore: string | undefined;
  for (let page = 0; page < 3; page++) {
    const events = await fetchEventsPage(session.projectId, session.id, { limit, before, worktreeId: session.worktreeId, includeRemoved: true });
    const hasOlder = events.length >= limit + TAIL_DEDUPE_OVERLAP;
    const held = hasOlder ? TAIL_DEDUPE_OVERLAP : 0;
    const stitched = [...events, ...overlap];
    const withheld = new Set(events.slice(0, held).map(({ id }) => id));
    const canonical = sharedDedupeUserMessageEvents(stitched);
    const canonicalIds = new Set(canonical.map(({ id }) => id));
    const visible = canonical.filter(({ id }) => !withheld.has(id));
    const cursorBefore = (id: string) => {
      let index = stitched.findIndex((event) => event.id === id);
      // A provider echo can precede its canonical marker. Keep the pair
      // together when returning a cursor so the next page can't revive it.
      while (index > 0 && !canonicalIds.has(stitched[index - 1].id)) index--;
      return stitched[index].id;
    };
    for (let index = visible.length - 1; index >= 0; index--) {
      const event = visible[index];
      const text = voiceMessageText(event);
      if (!text) continue;
      messages.push({
        role: event.type === "user_message" ? "user" : "assistant",
        text: text.slice(0, 1500),
        timestamp: event.timestamp,
        clipped: text.length > 1500,
      });
      if (messages.length === maxMessages) {
        return { messages: messages.reverse(), nextBefore: index > 0 || hasOlder ? cursorBefore(event.id) : undefined };
      }
    }
    if (!hasOlder) return { messages: messages.reverse(), nextBefore: undefined };
    // Hold the unverified head until the next read supplies its older neighbors.
    overlap = events.slice(0, held);
    nextBefore = cursorBefore(events[held].id);
    before = events[0].id;
  }
  return { messages: messages.reverse(), nextBefore };
}

function voiceMessageText(event: AgentEvent): string {
  if (event.type === "user_message") {
    return typeof event.data?.text === "string" ? event.data.text.trim() : "";
  }
  if (event.type !== "assistant_response" || !Array.isArray(event.data?.content)) return "";
  return event.data.content.flatMap((block: { type?: unknown; text?: unknown; content?: unknown } | null) => {
    const text = block?.text ?? block?.content;
    return block?.type === "text" && typeof text === "string" ? [text.trim()] : [];
  }).filter(Boolean).join("\n");
}

function contentPage(field: "body" | "prompt", content: string, offset: number) {
  const end = offset + 6000;
  return { [field]: content.slice(offset, end), nextOffset: end < content.length ? end : undefined };
}

function briefItem(task: TaskView, names: ReadonlyMap<string, string>) {
  return {
    id: task.id, title: task.title, project: names.get(task.projectId), status: task.status,
    pr: voicePr(task), prNumber: task.pr?.number,
    verifiedReady: task.verification?.stage === "approved",
    detail: task.verification?.stage === "blocked" && task.verification.findings ? voiceExcerpt(task.verification.findings) : undefined,
  };
}

async function briefSession(task: TaskView, id: string) {
  const session = task.sessions?.find((entry) => entry.id === id);
  const source = voiceSessionRole(task, id);
  const base = source === "attached agent" && session?.title ? { source, title: session.title.slice(0, 100) } : { source };
  if (session?.state === "running") return { ...base, running: true };
  try {
    const events = await fetchEventsPage(task.projectId, id, {
      limit: 32, worktreeId: task.worktreeId, includeRemoved: true,
    });
    // Terminal events aren't normally persisted. Only use trailing prose
    // from an idle session, never progress preceding a tool or new prompt.
    const blocks: string[] = [];
    for (const event of events.reverse()) {
      if (event.sessionId !== id) continue;
      if (event.type === "assistant_response" && event.data.phase === "commentary") break;
      if (event.type === "assistant_response") {
        const text = voiceMessageText(event);
        if (text) blocks.unshift(text);
        if (session?.provider !== "claude" && blocks.length) break;
      } else if (event.type === "user_input_requested" && session?.state === "needs_attention" && !blocks.length) {
        const questions = event.data.questions;
        const question = Array.isArray(questions) && questions[0]?.question;
        return { ...base, request: typeof question === "string" ? voiceExcerpt(question) : "User input requested" };
      } else if (event.type === "tool_approval_requested" && session?.state === "needs_attention" && !blocks.length) {
        const tool = event.data.toolName;
        return { ...base, request: "Approve tool use" + (typeof tool === "string" ? " for " + tool.slice(0, 100) : "") };
      } else if (["user_message", "tool_call", "tool_result", "user_input_response", "tool_approval_response",
                  "run.failed", "error", "run_cancelled", "run.cancelled"].includes(event.type)) break;
    }
    if (blocks.length) return { ...base, latestReply: voiceExcerpt(blocks.join("\n")) };
  } catch {
    // Missing or archived transcripts must not drop other results on the page.
  }
  return { ...base, unavailable: true };
}

async function briefEvidence(task: TaskView) {
  const work = task.verification;
  const recent = [...(task.sessions ?? [])].sort((a, b) =>
    Number(b.state === "needs_attention") - Number(a.state === "needs_attention") ||
    (b.lastActiveAt ?? "").localeCompare(a.lastActiveAt ?? ""));
  const ids = new Set([
    task.primarySessionId, work?.verifierId, work?.reviewerId,
    ...recent.map(s => s.id), ...(task.sessionIds ?? []),
  ]);
  const selected = [...ids].filter((id): id is string => !!id && task.sessionIds?.includes(id)).slice(0, 4);
  return {
    implementationReport: work?.evidence && voiceExcerpt(work.evidence),
    verificationStage: work?.stage,
    verificationFindings: work?.stage !== "blocked" && work?.findings ? voiceExcerpt(work.findings) : undefined,
    review: work?.review && { passed: work.review.passed, findings: voiceExcerpt(work.review.findings) },
    verificationFailure: task.verificationFailure && voiceExcerpt(task.verificationFailure.text),
    sessions: await Promise.all(selected.map(id => briefSession(task, id))),
  };
}

async function buildBrief(
  tasks: TaskView[], names: ReadonlyMap<string, string>, reviewOnly: boolean,
  cursor: unknown, continuations: LookupContinuations,
) {
  const { needsAttention, inReview, running } = buildTaskQueue(tasks);
  const priority = reviewOnly ? [...inReview] : [...needsAttention, ...inReview];
  // Represent both queues on the first page while keeping immediate blockers first.
  if (!reviewOnly && needsAttention.length >= 3 && inReview.length) {
    priority.splice(needsAttention.length, 1);
    priority.splice(2, 0, inReview[0]);
  }
  const scope = JSON.stringify([reviewOnly, [...names.keys()].sort()]);
  const previous = typeof cursor === "string" ? continuations.get(cursor) : undefined;
  if (cursor !== undefined && previous?.scope !== scope) {
    return { error: "That brief has expired or its scope changed. Ask whether to start a fresh brief." };
  }
  const currentById = new Map(priority.map((task) => [task.id, task]));
  const ids = previous ? previous.ids.filter((id) => currentById.has(id)) : [...currentById.keys()];
  const pageSize = 3;
  const nextCursor = ids.length > pageSize
    ? saveContinuation(continuations, scope, ids.slice(pageSize))
    : undefined;
  return {
    projects: [...names.values()],
    pendingCount: tasks.length,
    needsAttentionCount: needsAttention.length,
    inReviewCount: inReview.length,
    runningCount: running.length,
    items: await Promise.all(ids.slice(0, pageSize).map(async (id) => {
      const task = currentById.get(id)!;
      return { ...briefItem(task, names), ...await briefEvidence(task) };
    })),
    remainingCount: Math.max(0, ids.length - pageSize),
    nextCursor,
  };
}

function buildClosures(tasks: TaskView[], names: ReadonlyMap<string, string>) {
  const eligible = tasks.filter((task) =>
    task.status === "in_review" &&
    !["verify", "review", "recheck", "revise"].includes(task.verification?.stage ?? "")
  ).sort((a, b) => a.latestActivityAt.localeCompare(b.latestActivityAt));
  const group = (state: "MERGED" | "CLOSED", detail: string) => {
    const candidates = eligible.filter((task) => task.pr?.state === state);
    return { count: candidates.length, top: candidates.slice(0, 3).map((task) => ({ ...briefItem(task, names), detail })) };
  };
  return {
    projects: [...names.values()],
    pendingCount: tasks.length,
    canClose: group("MERGED", "Linked PR merged"),
    checkBeforeClosing: group("CLOSED", "Linked PR closed without merging. Confirm the work was intentionally dropped or superseded."),
  };
}

export class VoiceApiError extends Error {
  constructor(message: string, readonly setup: boolean) {
    super(message);
  }
}

async function voiceRequest(path: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(`/api/voice/${path}`, init);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new VoiceApiError(
      typeof body.error === "string" ? body.error : "Controller couldn’t complete the voice request.",
      body.setup === true,
    );
  }
  return response;
}

export async function voiceKeyStatus(signal?: AbortSignal): Promise<{ configured: boolean }> {
  return (await voiceRequest("key", { signal })).json();
}

export async function changeVoiceKey(key: string | null): Promise<{ configured: boolean }> {
  return (await voiceRequest("key", key === null ? { method: "DELETE" } : {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key }),
  })).json();
}

export async function getVoiceUpdates(signal: AbortSignal): Promise<VoiceTaskState[]> {
  return (await voiceRequest("updates", { signal })).json();
}

export async function negotiateVoice(sdp: string, signal: AbortSignal, coordinator?: boolean): Promise<string> {
  return (await voiceRequest("call", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sdp, coordinator }),
    signal,
  })).text();
}

export interface VoiceConfirmation {
  confirmationRef: string;
  followUpTaskId?: string;
  doneTaskId?: string;
  expiresAt: number;
  skillName?: string;
  id: string;
  title: string;
  detail: string;
}

export async function getCoordinatorReply(token: string, signal: AbortSignal): Promise<CoordinatorReply> {
  return (await voiceRequest("reply", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }), signal,
  })).json();
}

export function stopCoordinatorReply(token: string) {
  void voiceRequest("reply", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token, stop: true }), keepalive: true,
  }).catch(() => {}); // Server expires abandoned subscriptions.
}

export interface VoiceActionResult {
  coordinator?: { token: string; project: string };
  message: string;
  url?: string;
}

// Cleanup may run during pagehide. Unreachable servers also expire unused IDs.
export function discardVoiceAction(pendingId: string) {
  void voiceActionRequest("prepare", { action: "cancel_pending", pendingId }, true).catch(() => {});
}

function voiceActionRequest(path: string, body: unknown, keepalive = false) {
  return voiceRequest(`actions/${path}`, {
    keepalive,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function prepareVoiceAction(args: unknown): Promise<{
  confirmation?: VoiceConfirmation;
  coordinatorProjectId?: string;
  message?: string;
  error?: string;
  matches?: unknown[];
  preferences?: Array<{ key: string; content: string }>;
}> {
  return (await voiceActionRequest("prepare", args)).json();
}

export async function confirmVoiceAction(id: string): Promise<VoiceActionResult> {
  return (await voiceActionRequest("confirm", { id })).json();
}
