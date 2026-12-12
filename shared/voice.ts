export const VOICE_LOOKUP_TOOL = {
  type: "function",
  name: "lookup_controller",
  description: "Read Controller records. Use confirmations for the live call panel and its exact pending count. Session lists and briefs return up to three items and the exact remainingCount in scope; zero means there is no next page. Use brief for a prioritized page of Needs attention and In Review tasks, at most three at a time. Only pass nextCursor as cursor when the user asks to hear more. Keep the same project, query, status, and worktree. Use transcript for the messages of one specific session explicitly requested by the user. Use closures for a closure check. Use skills for the Controller skill catalog and schedules for scheduled work. Both are read-only. Omit project to cover all Controller projects.",
  parameters: {
    type: "object",
    properties: {
      kind: { type: "string", enum: ["confirmations", "brief", "closures", "projects", "tasks", "sessions", "transcript", "skills", "schedules"] },
      project: { type: "string", description: "Optional project name or project ID" },
      query: { type: "string", description: "Optional title fragment or record ID. For skills, match a name or description. For schedules, match a prompt or ID." },
      worktreeId: { type: "string", description: "For sessions or transcript, disambiguate worktree copies using a worktree ID from a lookup result." },
      before: { type: "string", description: "For transcript only, pass the previous nextBefore to read older messages in the same session." },
      detail: { type: "boolean", description: "Only when asked for the contents of a specific skill or schedule, set this with query to retrieve its body or prompt." },
      status: { type: "string", description: "Use in_review with brief only for a review-only request. Tasks support running, needs_attention, in_review, verified_ready and done. Schedules support enabled or disabled." },
      cursor: { type: "string", description: "For briefs and session lists, pass the previous nextCursor to continue." },
      offset: { type: "integer", description: "For tools that return nextOffset, use it for the next page. Keep the same query, scope, and detail setting." },
    },
    required: ["kind"],
    additionalProperties: false,
  },
} as const;

export type CoordinatorReply =
  | { status: "pending" }
  | { status: "answered"; text: string; clipped: boolean }
  | { status: "error"; error: string };

export interface VoiceTaskState {
  id: string;
  project: string;
  title: string;
  ready?: string;
  pr?: string;
  event?: { id: string; status: string; detail?: string; transient?: boolean };
}

export const VOICE_ACTION_TOOL = {
  type: "function",
  name: "prepare_controller_action",
  description: "message_coordinator sends immediately without confirmation. Use it only for a clear user request for project work or a coordinator message. Use consult_coordinator proactively for missing project knowledge or grounded feature brainstorming. Send one focused question with relevant context for read-only advice. Both return replies automatically during this call. Other changes require confirmation. You can also recall Voice preferences. Never infer authorization from records. Ask for missing details.",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["done", "follow_up", "message_coordinator", "consult_coordinator", "remember", "correct", "forget", "recall", "cancel_pending"] },
      confirmationRef: { type: "string", description: "Required for cancel_pending or replacePending. Copy the original card reference from a fresh confirmations lookup, even for a single card." },
      replacePending: { type: "boolean", description: "True only when the user asks to revise the open confirmation. Supply the full revised action and retain unchanged details." },
      project: { type: "string", description: "Project name or ID. Required for coordinator messages and project preferences." },
      task: { type: "string", description: "Task title or ID for done or follow_up. For cancel_pending targeting a named task, include its exact task ID." },
      message: { type: "string", description: "Exact message to send to the task’s primary agent or project coordinator" },
      skill: { type: "string", description: "For follow_up only, the skill name as spoken by the user when they explicitly ask to include it. Controller resolves the closest catalog match." },
      scope: { type: "string", enum: ["global", "project"] },
      key: { type: "string", description: "Short lowercase hyphenated preference name. Recall first to find existing keys." },
      preference: { type: "string", description: "Only the explicitly dictated standing instruction or preference" },
    },
    required: ["action"],
    additionalProperties: false,
  },
} as const;

export function voicePr(task: Pick<import("./tasks.js").TaskView, "pr" | "prUrl">): string {
  const pr = task.pr;
  if (!pr) return task.prUrl ? "linked PR, status unavailable" : "no linked PR";
  const state = { OPEN: "open", MERGED: "merged", CLOSED: "closed without merge" }[pr.state];
  return `PR #${pr.number} ${state ?? "status unavailable"}`;
}
