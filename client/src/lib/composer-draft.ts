/*
 * Composer draft persistence (issue #251).
 *
 * The chat composer text + active skill chips are mirrored to localStorage so
 * an in-progress message survives navigation that re-mounts SessionView
 * (session / worktree / project switch, opening Settings, archive flows) and a
 * reload.
 *
 * Scope is per-session so drafts never bleed across sessions. A session that
 * doesn't exist yet (the new-session view) is keyed by project + worktree so a
 * half-written prompt survives navigating into and out of that view.
 *
 * Pending attachments are intentionally NOT persisted: they wrap live `File`
 * objects, which can't be serialized to localStorage without copying
 * potentially large blobs and would still lose file identity on restore. Only
 * the text and skill chips are restored.
 *
 * The agent + run options (provider, model, mode, reasoning effort, service
 * tier) are persisted only for the new-session view, where they are user-chosen
 * for a not-yet-created session. For existing sessions these come from the
 * persisted session on the server, so the draft never carries them.
 */
import type { AgentSkill, ReasoningEffort, ServiceTier } from "../api.ts";

export interface ComposerDraft {
  text: string;
  skills: AgentSkill[];
  submissionId?: string;
  provider?: string;
  model?: string;
  mode?: "default" | "plan";
  reasoningEffort?: ReasoningEffort;
  serviceTier?: ServiceTier;
}

const EMPTY_DRAFT: ComposerDraft = { text: "", skills: [] };

const REASONING_EFFORTS: readonly ReasoningEffort[] = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
];
const SERVICE_TIERS: readonly ServiceTier[] = ["fast", "flex"];

/** Build the localStorage key for a session's (or new-session view's) draft. */
export function buildComposerDraftKey(
  sessionId: string | undefined,
  projectId: string,
  worktreeId?: string
): string {
  if (sessionId) return `composerDraft:${sessionId}`;
  return `composerDraft:new:${projectId}:${worktreeId ?? "main"}`;
}

/** Read and validate a stored draft. Returns an empty draft on miss/corruption. */
export function loadComposerDraft(key: string): ComposerDraft {
  if (typeof window === "undefined") return EMPTY_DRAFT;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return EMPTY_DRAFT;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const draft: ComposerDraft = {
      text: typeof parsed.text === "string" ? parsed.text : "",
      skills: normalizeDraftSkills(parsed.skills),
    };
    if (typeof parsed.submissionId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(parsed.submissionId)) {
      draft.submissionId = parsed.submissionId;
    }
    // Agent + run options are optional and only present on new-session drafts.
    // Validate enum-typed fields so stale/corrupt values fall back to defaults
    // at the call site; provider/model are free-form strings validated
    // downstream (against the live provider list / model catalog).
    if (typeof parsed.provider === "string") draft.provider = parsed.provider;
    if (typeof parsed.model === "string") draft.model = parsed.model;
    if (parsed.mode === "default" || parsed.mode === "plan") {
      draft.mode = parsed.mode;
    }
    if (REASONING_EFFORTS.includes(parsed.reasoningEffort as ReasoningEffort)) {
      draft.reasoningEffort = parsed.reasoningEffort as ReasoningEffort;
    }
    if (SERVICE_TIERS.includes(parsed.serviceTier as ServiceTier)) {
      draft.serviceTier = parsed.serviceTier as ServiceTier;
    }
    return draft;
  } catch {
    return EMPTY_DRAFT;
  }
}

/** Persist a draft. Best-effort: storage failures (quota) are swallowed. */
export function saveComposerDraft(key: string, draft: ComposerDraft): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, JSON.stringify(draft));
  } catch {
    // Best-effort: a quota or serialization failure shouldn't break typing.
  }
}

/** Remove a stored draft (after send/steer or an explicit clear). */
export function clearComposerDraft(key: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Best-effort: ignore storage failures.
  }
}

/** Keep only entries that match the AgentSkill shape; drop anything malformed. */
function normalizeDraftSkills(value: unknown): AgentSkill[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is AgentSkill =>
      Boolean(entry) &&
      typeof (entry as AgentSkill).name === "string" &&
      typeof (entry as AgentSkill).description === "string" &&
      typeof (entry as AgentSkill).path === "string" &&
      typeof (entry as AgentSkill).scope === "string"
  );
}
