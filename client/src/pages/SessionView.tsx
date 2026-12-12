import { useComposerModels } from "../lib/composer-models.ts";
import { useCoordinatorSwitch } from "../lib/coordinator-switch.ts";
import { markCoordinatorSeen, switchCoordinator } from "../api.ts";
import { MarkdownImage } from "../components/MarkdownImage.tsx";
import { Fragment, memo, useCallback, useMemo, useState, useEffect, useLayoutEffect, useRef, createContext, useContext } from "react";
import { diffLines } from "diff";
import { ArrowLeft, ArrowDown, ArrowUp, Loader2, Copy, Check, ChevronDown, ChevronRight, TerminalSquare, MessageSquare, Square, Diff, PanelRight, Zap, Plus, X, Paperclip, FileText, FileCode, Folder, FolderOpen, StepForward, Play, Sparkles, Globe2, RefreshCw, Pencil, Archive, GitFork, ListChecks } from "lucide-react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { visit, SKIP } from "unist-util-visit";
import type { Root, Text, Link, InlineCode } from "mdast";
import {
  CONTROLLER_URI_PATTERN,
  parseControllerUri,
  type ControllerLinkTarget,
} from "../../../shared/conversation-links.ts";
import { sharedDedupeUserMessageEvents } from "../../../shared/events-dedupe.ts";
import {
  stitchPaginatedEvents,
  TAIL_DEDUPE_OVERLAP,
} from "../../../shared/events-pagination.ts";
import type { PullRequest } from "../../../shared/controller.ts";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  DialogClose,
} from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { Kbd } from "@/components/ui/kbd";
import { Terminal, type TerminalHandle } from "@/components/terminal";
import { TerminalMobileControls } from "@/components/terminal-mobile-controls";
import { PrPanel } from "@/components/PrPanel";
import { PullRequestBadge, PullRequestStateIcon } from "@/components/PullRequestBadge";
import { TaskDetailsPanel } from "../components/TaskDetailsPanel.tsx";
import { FocusConversationControls } from "@/components/focus-conversation-controls";
import { JumpToBottomButton } from "@/components/JumpToBottomButton";
import { useSessionRelationships } from "@/lib/session-relationships.ts";
import { useResizablePanel } from "@/lib/useResizablePanel";
import { isControllerAvailable } from "@/lib/controller";
import { formatChord, matchesEvent, parseChord } from "@/lib/shortcut-match";
import { useFilePanelShortcuts } from "@/lib/useFilePanelShortcuts";
import {
  isRightPanelResizeHandleVisible,
  isRightPanelVisible as isRightPanelMounted,
  getRightPanelInlineWidthStyle,
  rightPanelContainerClass,
  type RightPanelTab,
  type MobilePanel,
} from "@/lib/right-panel-visibility";
import { FileFinderDialog } from "@/components/FileFinderDialog";
import { SourceImagePreview } from "@/components/SourceImagePreview";
import { SourceEditor } from "@/components/SourceEditor";
import {
  usePreviewPane,
  useActivePreviewPane,
  usePreviewOpen,
  type PreviewPaneState,
} from "@/components/PreviewBrowserPool";
import {
  fetchActiveRuntimes,
  fetchAgents,
  fetchEvents,
  fetchEventsPage,
  fetchBranchDiff,
  fetchGitDiff,
  fetchPullRequest,
  fetchSourceDirectory,
  fetchSourceFile,
  fetchSourceIndex,
  fetchTerminalTabs,
  fetchAgentProviders,
  fetchSession,
  fetchSessionTitle,
  fetchWorktrees,
  dismissSessionUserInput,
  fetchAgentSkills,
  runProjectScript,
  startSession,
  stopSession,
  branchSession,
  steerSession,
  submitSessionUserInput,
  updateSessionTitle,
  fetchSessionQueue,
  fetchQueueSnapshot,
  enqueueSessionMessage,
  removeSessionQueuedMessage,
  stopSessionMonitor,
  type QueuedMessage,
  type QueuedMessageInput,
  type AgentSkill,
  type Project,
  type SourceDirectoryEntry,
  type SourceFile,
  uploadSessionAttachments,
  updateTerminalTabs,
  type Worktree,
  type TerminalTab,
  type AgentEvent,
  type AgentProviderInfo,
  type Model,
  type PlanStep,
  type ReasoningEffort,
  type ServiceTier,
  type SessionStreamEvent,
  type SessionAttachment,
  type UserInputQuestion,
  submitToolApproval,
  type TaskView,
  type ToolApprovalDecision,
} from "../api.ts";
import { canonicalProviderId } from "../lib/provider-id.ts";
import { settledSubmissions, transcriptEventKey, pendingMessageAfterRefresh, updateSessionTranscript, visibleSessionEvents, type SessionTranscript } from "../lib/session-transcript.ts";
import { isStreamVisible } from "../lib/session-stream-visibility.ts";
import {
  continueEmulatedSteerInBackground,
  type BackgroundEmulatedSteer,
} from "../lib/background-emulated-steer.ts";
import {
  parseSkillTokenAtCaret,
  removeSkillToken,
  buildSkillHistoryText,
  buildSkillAgentText,
  parseSkillMarkers,
} from "../lib/skill-picker.ts";
import {
  parseMentionTokenAtCaret,
  removeMentionToken,
  buildMentionContextBlock,
  scoreMentionCandidate,
  normalizeMentionPath,
  inferMentionType,
  parseMentionBlock,
  type FileMention,
} from "../lib/file-picker.ts";
import {
  formatSelectionToken,
  parseSelectionBlock,
  normalizeRanges,
  truncatePreview,
  type LineRange,
  type SelectionMention,
} from "../../../shared/diff-selection.ts";
import { CoordinatorPrompts, getStoppedPromptText, type StoppedPrompt } from "../lib/stopped-prompt.ts";
import { modelProviderLabel } from "../lib/model-labels.ts";
import {
  buildComposerDraftKey,
  loadComposerDraft,
  saveComposerDraft,
  clearComposerDraft,
  type ComposerDraft,
} from "../lib/composer-draft.ts";
import {
  hideReplayedCodexSteers,
  shouldEnqueueCodexSteer,
  type NativeSteerState,
} from "../lib/codex-steer-state.ts";
import { describeApprovalInput } from "../lib/describe-approval-input.ts";
import { getLatestPendingToolApproval } from "../lib/pending-tool-approval.ts";
import { extractFilesFromClipboard } from "../lib/clipboard-files.ts";
import {
  getComposerLayout,
  MOBILE_COMPOSER_MEDIA_QUERY,
} from "../lib/mobile-composer.ts";
import { getConversationCountdown } from "../lib/focus-conversation-countdown.ts";
import { parseFollowUpMarker } from "../lib/follow-up-markers.ts";
import { useSessionRuntimeState, filterVisibleQueue } from "../lib/session-runtime-state.ts";

interface SessionViewProps {
  projectId: string;
  sessionId?: string;
  worktreeId?: string;
  project?: Project;
  projectTaskQueue?: React.ReactNode;
  onCoordinatorChanged?: () => void;
  mobileSidebarOpen?: boolean;
  mobileSidebarTriggerRef?: React.RefObject<HTMLButtonElement | null>;
  onMobileSidebarClose?: () => void;
  onMobileHeadingChange?: (heading: { sessionId: string; title: string; context: string }) => void;
  onSessionCreated: (sessionId: string) => void;
  onBackgroundComplete?: (sessionId: string) => void;
  // Navigates to another conversation referenced by a `controller://` link in
  // the transcript. Resolves the short form (session-only) to its owning
  // project/worktree before navigating. No-op if the parent doesn't provide it.
  onOpenConversation?: (target: ControllerLinkTarget) => void;
  // A request from outside (e.g. the sidebar PR badge) to open the PR tab.
  // Each new id opens it once; the parent clears it via the handled callback.
  prPanelRequestId?: number;
  onPrPanelRequestHandled?: () => void;
  /**
   * Effective shortcut bindings for the focus-queue chords (Next /
   * Stay / Done). `null` while the settings hook is still loading.
   * SessionView reads these so the inline "press Ctrl+S to stay"
   * listener matches the user's rebinds. See issue #235.
   */
  shortcutBindings?: import("../../../shared/shortcuts.ts").ShortcutBindings | null;
  autoAdvance?: boolean;
  onToggleAutoAdvance?: () => void;
  onFocusDone?: () => void;
  onFocusSkip?: () => void;
  /*
   * The task this conversation belongs to (design §5); `null` when it is
   * not a task's, `undefined` while it is still being looked up.
   */
  task?: TaskView | null;
  /* Receives a task updated from the details panel. */
  onTaskChange?: (task: TaskView) => void;
  onReopenTask?: (task: TaskView) => void;
  /* Start a new conversation in the task's worktree (it joins the task). */
  onNewTaskSession?: (task: TaskView) => void;
  // Opens the archive confirmation dialog for the current session.
  // Owned by the parent because it shares its `archiveConfirmOpen`
  // state with the mobile header archive button (App.tsx) so a single
  // dialog covers both surfaces. No-op if the parent doesn't provide it.
  onArchive?: () => void;
  /**
   * Reports the live git/branch diff totals so the parent can mirror
   * the desktop header's `+X -Y` chip in surfaces that aren't owned
   * by this component (e.g. the mobile top header in App.tsx). The
   * callback fires when the summary actually changes; pass `null`
   * when there are no changes to report or no session is open.
   */
  onDiffSummary?: (summary: { added: number; deleted: number } | null) => void;
  /** Mirrors the Files editor's dirty state for app-level navigation guards. */
  onSourceEditorDirtyChange?: (dirty: boolean) => void;
  onSourceEditorDraftEdit?: () => void;
  // Fires after the session title is renamed so the parent can refresh
  // other views (sidebar, focus queue) that cache the title separately.
  onTitleChange?: () => void;
  // Fires right after the user sends a message (or answers an agent
  // prompt), with the id of the session the message was sent from.
  // The parent can use this to advance to the next focus item. See
  // issue #81 follow-up: "respond and advance to the next
  // conversation".
  onFocusAdvanceAfterSend?: (sessionId: string) => void;
  /**
   * When non-null, a focus-advance countdown has been scheduled after
   * a send. While this is set, SessionView preserves the in-flight
   * user-message bubble in the originating session (we skip the
   * session-change cleanup that would otherwise wipe it) so the user
   * always has time to see the message they just sent. The conversation
   * controls render the countdown and Stay action; typing in the
   * originating composer also cancels it.
   */
  focusAdvanceCountdown?: {
    sentFromSessionId: string;
    scheduledAt: number;
    durationMs: number;
    onCancel: () => void;
  } | null;
}

type StreamItem = (
  | { type: "assistant"; text: string }
  | { type: "user_message"; text: string; attachments?: SessionAttachment[]; eventId?: string }
  | { type: "reasoning"; text: string }
  | { type: "tool_call"; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; name?: string; content: string; isError: boolean }
  | { type: "plan_updated"; explanation: string | null; plan: PlanStep[] }
  | { type: "plan_delta"; id: string; delta: string }
  | { type: "user_input_requested"; id: string; questions: UserInputQuestion[] }
  | {
      type: "tool_approval_requested";
      id: string;
      toolName: string;
      input: Record<string, unknown>;
    }
  | {
      type: "tool_approval_response";
      requestId: string;
      decision: "allow_once" | "deny";
      reason?: "aborted" | "eof" | "error";
    }
  | { type: "thread_status"; status: string; activeFlags: string[] }
  | { type: "error"; text: unknown }
  | { type: "run_cancelled"; reason: string }
  // In-memory liveness ping (issue #386). Renders as a small
  // "still running" indicator so users see that the agent is
  // alive-but-idle during long synchronous tool calls (e.g.
  // `gh pr checks --watch` waiting on CI) instead of presenting
  // a frozen transcript. Not persisted, so reloads never see
  // past pings. Kept as a stream item type — same shape as
  // `thread_status` — so the working-group renderer naturally
  // groups consecutive pings together.
  | { type: "run_idle"; timestamp: string }
) & { at: number };

function isSessionIsolationDebugEnabled(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem("debugSessionIsolation") === "1";
  } catch {
    return false;
  }
}

function debugSessionIsolation(event: string, data: Record<string, unknown>) {
  if (!isSessionIsolationDebugEnabled()) return;
  console.debug(`[session-isolation] ${event}`, data);
}

const REASONING_EFFORT_OPTIONS: Array<{
  value: ReasoningEffort;
  label: string;
}> = [
  { value: "minimal", label: "Minimal" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "XHigh" },
  { value: "none", label: "None" },
];

const CLAUDE_REASONING_EFFORTS = new Set<ReasoningEffort>([
  "low",
  "medium",
  "high",
  "xhigh",
]);

function supportsReasoningEffort(provider: string): boolean {
  return provider === "codex" || provider === "claude";
}

function supportsServiceTier(provider: string): boolean {
  return provider === "codex";
}

/*
 * Whether the provider can steer a running turn natively (Codex's
 * `turn/steer`). All providers support steering in the UI; the others
 * emulate it by stopping the run and resuming with the steer text. See
 * issue #113.
 */
function usesNativeSteering(provider: string): boolean {
  return provider === "codex";
}

// Label for the steer chord, platform-aware (Cmd on macOS, Ctrl elsewhere).
const IS_MAC =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const STEER_KEY_LABEL = IS_MAC ? "⌘+Enter" : "Ctrl+Enter";

// Touch devices use an on-screen keyboard whose Return key should insert a
// newline rather than submit — there's no Shift+Enter affordance, and the
// composer has a dedicated Send button. Detected via a coarse pointer so a
// narrow desktop window (which still has a physical keyboard) keeps the
// Enter-to-send keymap.
const IS_TOUCH_DEVICE =
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(pointer: coarse)").matches;
function supportsAttachments(provider: string): boolean {
  return provider === "anita" || provider === "codex" || provider === "claude";
}

function modelAcceptsAttachments(model: Model | undefined): boolean {
  if (!model) return false;
  if (model.provider === "codex" || model.provider === "claude") return true;
  // For Anita and other providers, defer to the per-model capability flag
  // reported by `anita models --json`. Models without capabilities are
  // treated as not supporting attachments.
  if (!model.capabilities) return false;
  return model.capabilities.images || model.capabilities.files;
}

function isImageMimeType(mimeType: string): boolean {
  return mimeType.startsWith("image/");
}

function isFileMimeType(mimeType: string): boolean {
  return !isImageMimeType(mimeType);
}

const MAX_ATTACHMENT_COUNT = 5;
const MAX_ATTACHMENT_SIZE = 15 * 1024 * 1024;
const MAX_ATTACHMENT_TOTAL_SIZE = 35 * 1024 * 1024;
const SUPPORTED_ATTACHMENT_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/heic",
  "image/heif",
  "image/gif",
  "image/webp",
  "application/pdf",
  "application/json",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/zip",
]);
const PREVIEWABLE_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

interface ComposerAttachment {
  id: string;
  file: File;
  previewUrl?: string;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getFileDisplayName(file: File): string {
  const name = typeof file.name === "string" ? file.name.trim() : "";
  return name || "attachment";
}

function getFileMimeType(file: File): string {
  return typeof file.type === "string" && file.type.trim()
    ? file.type.trim()
    : "application/octet-stream";
}

function makeClientId(prefix: string): string {
  const cryptoApi = typeof globalThis.crypto === "object" ? globalThis.crypto : undefined;
  if (typeof cryptoApi?.randomUUID === "function") {
    return `${prefix}-${cryptoApi.randomUUID()}`;
  }
  if (typeof cryptoApi?.getRandomValues === "function") {
    const values = new Uint32Array(2);
    cryptoApi.getRandomValues(values);
    return `${prefix}-${Date.now().toString(36)}-${values[0].toString(36)}-${values[1].toString(36)}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      resolve(result.includes(",") ? result.split(",")[1] : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

function normalizeToolResultContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (content == null) return "";

  try {
    return JSON.stringify(content, null, 2);
  } catch {
    return String(content);
  }
}

function normalizeMarkdownText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value == null) return "";
  if (Array.isArray(value)) {
    return value
      .map((item) => normalizeMarkdownText(item))
      .filter(Boolean)
      .join("\n");
  }
  if (typeof value === "object") {
    const raw = value as Record<string, unknown>;
    if (typeof raw.text === "string") return raw.text;
    if (typeof raw.content === "string") return raw.content;
  }

  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function truncateInlineText(value: string, maxLength: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength)}...`;
}

function CollapsibleUserMessage({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const openConversation = useContext(OpenConversationContext);
  const marker = parseFollowUpMarker(text);
  const target = marker?.sourceUri ? parseControllerUri(marker.sourceUri) : null;
  const visible = marker?.content ?? text;
  const lineCount = visible.split("\n").length;
  const shouldCollapse = lineCount > 12 || visible.length > 1000;

  return (
    <div>
      {marker ? <div className="mb-1.5 text-xs font-medium text-muted-foreground">
        {target && openConversation ? <button type="button" className="hover:underline" onClick={() => openConversation(target)}>From: {marker.label}</button> : <span>{marker.kind === "monitor" ? "Monitor" : "From"}: {marker.label}</span>}
      </div> : null}
      <div
        className={`whitespace-pre-wrap break-words ${
          !expanded && shouldCollapse ? "max-h-[15rem] overflow-hidden" : ""
        }`}
      >
        {visible}
      </div>
      {shouldCollapse && (
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          className="mt-1 cursor-pointer text-xs font-medium text-muted-foreground hover:text-foreground transition-colors"
        >
          {expanded ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  );
}

function buildToolInputPreview(input?: Record<string, unknown>): string {
  if (!input) return "";

  return Object.entries(input)
    .map(([key, value]) => {
      const stringValue =
        typeof value === "string" ? value : JSON.stringify(value);
      const maxLength = key === "cmd" || key === "command" ? 120 : 60;
      return `${key}: ${truncateInlineText(stringValue, maxLength)}`;
    })
    .join(", ");
}

// ---------------------------------------------------------------------------
// Diff utilities
// ---------------------------------------------------------------------------

interface DiffLine {
  kind: "add" | "del" | "ctx";
  text: string;
}

interface DiffFile {
  path: string;
  op: "add" | "delete" | "update";
  lines: DiffLine[];
}

function extractPatchText(input: Record<string, unknown>): string | null {
  const candidates: string[] = [];
  const collect = (v: unknown) => {
    if (typeof v === "string") candidates.push(v);
    else if (Array.isArray(v)) v.forEach(collect);
  };
  Object.values(input).forEach(collect);
  return candidates.find((s) => s.includes("*** Begin Patch")) ?? null;
}

function parseApplyPatch(input: Record<string, unknown>): DiffFile[] {
  const patchText = extractPatchText(input);
  if (!patchText) return [];

  const match = patchText.match(/\*\*\* Begin Patch\n([\s\S]*?)\*\*\* End Patch/);
  if (!match) return [];

  const files: DiffFile[] = [];
  const sections = match[1].split(/(?=\*\*\* (?:Add|Delete|Update) File:)/);

  for (const section of sections) {
    if (!section.trim()) continue;

    const addM = section.match(/^\*\*\* Add File: (.+)\n([\s\S]*)/);
    if (addM) {
      const lines = addM[2]
        .split("\n")
        .filter((l) => l.startsWith("+"))
        .map((l) => ({ kind: "add" as const, text: l.slice(1) }));
      files.push({ path: addM[1].trim(), op: "add", lines });
      continue;
    }

    const delM = section.match(/^\*\*\* Delete File: (.+)/);
    if (delM) {
      files.push({ path: delM[1].trim(), op: "delete", lines: [] });
      continue;
    }

    const updM = section.match(/^\*\*\* Update File: (.+)\n([\s\S]*)/);
    if (updM) {
      const lines: DiffLine[] = [];
      for (const raw of updM[2].split("\n")) {
        if (raw.startsWith("@@")) lines.push({ kind: "ctx", text: raw });
        else if (raw.startsWith("+")) lines.push({ kind: "add", text: raw.slice(1) });
        else if (raw.startsWith("-")) lines.push({ kind: "del", text: raw.slice(1) });
        else if (raw.startsWith(" ")) lines.push({ kind: "ctx", text: raw.slice(1) });
      }
      files.push({ path: updM[1].trim(), op: "update", lines });
    }
  }

  return files;
}

function parseStrReplaceDiff(input: Record<string, unknown>): DiffFile[] {
  const command = input.command as string | undefined;
  const path = (input.path as string | undefined) ?? "";

  if (command === "str_replace") {
    const oldStr = (input.old_string as string | undefined) ?? "";
    const newStr = (input.new_string as string | undefined) ?? "";
    const lines: DiffLine[] = [];
    for (const change of diffLines(oldStr, newStr)) {
      const text = change.value.replace(/\n$/, "");
      for (const line of text.split("\n")) {
        if (change.added) lines.push({ kind: "add", text: line });
        else if (change.removed) lines.push({ kind: "del", text: line });
        else lines.push({ kind: "ctx", text: line });
      }
    }
    return [{ path, op: "update", lines }];
  }

  if (command === "create" || command === "write") {
    const content = ((input.file_text ?? input.content ?? "") as string).replace(/\n$/, "");
    const lines = content.split("\n").map((text) => ({ kind: "add" as const, text }));
    return [{ path, op: "add", lines }];
  }

  return [];
}

function parseWriteFileDiff(input: Record<string, unknown>): DiffFile[] {
  const path = (input.path ?? input.file_path ?? "") as string;
  const content = ((input.content ?? input.file_text ?? "") as string).replace(/\n$/, "");
  if (!content) return [];
  const lines = content.split("\n").map((text) => ({ kind: "add" as const, text }));
  return [{ path, op: "add", lines }];
}

function parseUnifiedDiff(diffText: string, path: string, op: "add" | "delete" | "update"): DiffFile {
  const lines: DiffLine[] = [];
  for (const raw of diffText.split("\n")) {
    if (raw.startsWith("@@")) lines.push({ kind: "ctx", text: raw });
    else if (raw.startsWith("+")) lines.push({ kind: "add", text: raw.slice(1) });
    else if (raw.startsWith("-")) lines.push({ kind: "del", text: raw.slice(1) });
    else if (raw.startsWith(" ")) lines.push({ kind: "ctx", text: raw.slice(1) });
    // skip "\ No newline at end of file" markers
  }
  return { path, op, lines };
}

interface CodexFileChange {
  path: string;
  kind?: { type?: string; move_path?: string | null };
  diff?: string;
}

function parseFileChangeDiff(input: Record<string, unknown>): DiffFile[] {
  const changes = input.changes as CodexFileChange[] | undefined;
  if (!Array.isArray(changes) || changes.length === 0) return [];
  return changes
    .filter((c) => c.path)
    .map((c) => {
      const op = c.kind?.type === "add" ? "add" : c.kind?.type === "delete" ? "delete" : "update";
      return c.diff ? parseUnifiedDiff(c.diff, c.path, op) : { path: c.path, op, lines: [] };
    });
}

interface BrowserToolCall {
  action: string;
  /** Short, human-readable summary, e.g. `open localhost:5173`. */
  summary: string;
  /** Full shell command, shown when expanded. */
  raw: string;
}

function extractShellCommand(input?: Record<string, unknown>): string | null {
  if (!input) return null;
  const value = input.command ?? input.cmd;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map((part) => (typeof part === "string" ? part : "")).join(" ");
  }
  return null;
}

// Detect agent shell calls that drive the preview browser CLI so the timeline
// can label them clearly (issue #109). Agents invoke it by absolute path, e.g.
// `"/Users/x/coding-orchestrator/bin/controller-browser" open localhost:5173`.
function parseBrowserToolCall(input?: Record<string, unknown>): BrowserToolCall | null {
  const command = extractShellCommand(input);
  if (!command || !command.includes("controller-browser")) return null;
  const match = command.match(
    /controller-browser["']?\s+([A-Za-z-]+)(?:\s+([^\n]*))?/
  );
  const action = match?.[1] ?? "";
  const rest = (match?.[2] ?? "").trim();
  const summary = action
    ? `${action}${rest ? ` ${truncateInlineText(rest, 60)}` : ""}`
    : "browser";
  return { action, summary, raw: command };
}

function parseDiffFromToolCall(tool: string, input?: Record<string, unknown>): DiffFile[] {
  if (!input) return [];
  const t = tool.toLowerCase();
  if (t === "apply_patch" || t === "applypatch") return parseApplyPatch(input);
  if (t === "str_replace_based_edit_tool" || t === "str_replace_editor") return parseStrReplaceDiff(input);
  if (t === "write_file" || t === "create_file" || t === "edit_file") return parseWriteFileDiff(input);
  if (t === "filechange" || t === "file_change") return parseFileChangeDiff(input);
  return [];
}

function parseFullGitDiff(diff: string): DiffFile[] {
  if (!diff.trim()) return [];
  const files: DiffFile[] = [];
  const sections = diff.split(/(?=^diff --git )/m);
  for (const section of sections) {
    if (!section.trim()) continue;
    const pathMatch = section.match(/^diff --git a\/.+ b\/(.+)$/m);
    if (!pathMatch) continue;
    const filePath = pathMatch[1].trim();
    const isNew = /^new file mode/m.test(section) || /^--- \/dev\/null/m.test(section);
    const isDeleted = /^deleted file mode/m.test(section);
    const op: "add" | "delete" | "update" = isNew ? "add" : isDeleted ? "delete" : "update";

    // Only process lines inside hunks — skip all diff/index/---/+++ header lines
    const lines: DiffLine[] = [];
    let inHunk = false;
    for (const raw of section.split("\n")) {
      if (raw.startsWith("@@")) {
        inHunk = true;
        lines.push({ kind: "ctx", text: raw });
      } else if (inHunk) {
        if (raw.startsWith("+")) lines.push({ kind: "add", text: raw.slice(1) });
        else if (raw.startsWith("-")) lines.push({ kind: "del", text: raw.slice(1) });
        else if (raw.startsWith(" ")) lines.push({ kind: "ctx", text: raw.slice(1) });
      }
    }

    files.push({ path: filePath, op, lines });
  }
  return files;
}

/** A contiguous range of rendered row indices in a diff (issue #416). */
interface RowRange {
  start: number;
  end: number;
}

function rowLineNumber(line: ProcessedLine): number | undefined {
  if (line.kind === "hunk") return undefined;
  return line.kind === "del" ? line.oldLine : line.newLine;
}

function isRowSelected(ranges: RowRange[], row: number): boolean {
  return ranges.some((range) => row >= range.start && row <= range.end);
}

/**
 * Map selected rows to the line ranges carried by the chip token.
 * Each selected row contributes its own line number; the result is
 * sorted and merged by `normalizeRanges`.
 */
function rowsToLineRanges(
  processed: ProcessedLine[],
  rowRanges: RowRange[]
): LineRange[] | null {
  const lineRanges: LineRange[] = [];
  processed.forEach((line, j) => {
    const n = rowLineNumber(line);
    if (n !== undefined && isRowSelected(rowRanges, j)) {
      lineRanges.push(line.kind === "del"
        ? { start: n, end: n, side: "old" }
        : { start: n, end: n });
    }
  });
  return normalizeRanges(lineRanges);
}

const ProjectRootContext = createContext<string | undefined>(undefined);

/**
 * Selection-add callback context (issue #416). Provided by
 * `SessionView` and consumed by every diff renderer in the
 * transcript (`DiffBlock` inside a tool call card, `RunDiffCard`
 * after a turn, the `SelectableDiffView` rendered through both).
 * Using a context avoids threading the same prop through four
 * layers of memoized components — the call sites are deep in the
 * event-timeline tree and every additional prop would invalidate
 * the memo for the wrong reason.
 */
const SelectionAddContext = createContext<
  ((selection: SelectionMention) => void) | undefined
>(undefined);

interface SourceReference {
  path: string;
  line?: number;
}

interface OpenSourceReferenceOptions extends SourceReference {
  label: string;
}

interface SourceFilePreview {
  file: SourceFile;
  line?: number;
  navigationId?: number;
}

interface PreviewActions {
  available: boolean;
  open: (url: string) => void;
}

// `RightPanelTab` and `MobilePanel` are imported from
// `@/lib/right-panel-visibility` above; they're re-exported there
// so the pure visibility helpers and this component can share a
// single source of truth.

const OpenSourceReferenceContext = createContext<
  ((reference: OpenSourceReferenceOptions) => void) | undefined
>(undefined);
// Navigates to another conversation referenced by a `controller://` link in
// the transcript. Provided by SessionView, wired up the tree to App's
// session navigation. Undefined in surfaces that can't navigate.
const OpenConversationContext = createContext<
  ((target: ControllerLinkTarget) => void) | undefined
>(undefined);
const PreviewContext = createContext<PreviewActions>({ available: false, open: () => {} });

/*
 * remark plugin: turn bare `controller://` URIs into link nodes so they render
 * through `MarkdownLink` and become clickable. remark-gfm only autolinks
 * http(s)/www/email, so these internal URIs would otherwise stay inert.
 *
 * Two cases are handled:
 *  - plain `text` nodes: any embedded URIs are split out into link nodes.
 *  - `inlineCode` nodes that are *exactly* a URI: agents routinely wrap the
 *    link in backticks (e.g. `` `controller://...` ``), which renders as a
 *    code span. We turn the whole span into a link, keeping the monospace
 *    `<code>` text so it still reads like a URI.
 * Fenced code blocks and code spans that merely contain a URI alongside other
 * text are left untouched.
 */
function remarkControllerLinks() {
  return (tree: Root) => {
    visit(tree, "text", (node: Text, index, parent) => {
      if (!parent || index === undefined || parent.type === "link") return;

      const value = node.value;
      CONTROLLER_URI_PATTERN.lastIndex = 0;
      if (!CONTROLLER_URI_PATTERN.test(value)) return;

      const replacement: Array<Text | Link> = [];
      let lastIndex = 0;
      CONTROLLER_URI_PATTERN.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = CONTROLLER_URI_PATTERN.exec(value)) !== null) {
        const start = match.index;
        const end = start + match[0].length;
        if (start > lastIndex) {
          replacement.push({ type: "text", value: value.slice(lastIndex, start) });
        }
        replacement.push({
          type: "link",
          url: match[0],
          children: [{ type: "text", value: match[0] }],
        });
        lastIndex = end;
      }
      if (lastIndex < value.length) {
        replacement.push({ type: "text", value: value.slice(lastIndex) });
      }

      parent.children.splice(index, 1, ...replacement);
      // Continue after the nodes we just inserted.
      return [SKIP, index + replacement.length];
    });

    visit(tree, "inlineCode", (node: InlineCode, index, parent) => {
      if (!parent || index === undefined || parent.type === "link") return;
      if (!parseControllerUri(node.value)) return;

      const link: Link = {
        type: "link",
        url: node.value,
        children: [{ type: "inlineCode", value: node.value }],
      };
      parent.children.splice(index, 1, link);
      return SKIP;
    });
  };
}

const remarkPlugins = [remarkGfm, remarkControllerLinks];

/*
 * react-markdown's default url sanitizer strips unknown protocols, which would
 * blank out the `href` of our `controller://` links before `MarkdownLink` ever
 * sees it. Preserve those URIs and defer to the default for everything else.
 */
function controllerUrlTransform(url: string): string {
  if (parseControllerUri(url)) return url;
  return defaultUrlTransform(url);
}

const PREVIEW_URL_PATTERN =
  /\b(?:https?:\/\/[^\s"'`<>)\]]+|(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)[^\s"'`<>)\]]*|file:\/\/[^\s"'`<>)\]]+)/gi;

function extractPreviewUrls(text: string): string[] {
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const match of text.matchAll(PREVIEW_URL_PATTERN)) {
    const raw = match[0].replace(/[.,;:!?]+$/, "");
    const normalized = raw.startsWith("http") || raw.startsWith("file://") ? raw : `http://${raw}`;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    urls.push(normalized);
  }
  return urls.slice(0, 3);
}

function usePreviewActions(): PreviewActions {
  return useContext(PreviewContext);
}

function parseLocalCodeReference(href: string | undefined): SourceReference | null {
  if (!href) return null;
  let value = href.trim();
  if (!value) return null;

  if (typeof window !== "undefined") {
    const origin = window.location.origin;
    if (value.startsWith(`${origin}/`)) {
      value = value.slice(origin.length);
    }
  }

  if (!value.startsWith("/") || value.startsWith("//")) return null;

  try {
    value = decodeURI(value);
  } catch {
    return null;
  }

  const match = value.match(/^(.*?):([1-9]\d*)$/);
  if (!match) return { path: value };
  return {
    path: match[1],
    line: Number.parseInt(match[2], 10),
  };
}

function relativizePath(path: string, root: string | undefined): string {
  if (!root) return path;
  const trimmedRoot = root.replace(/\/+$/, "");
  if (path === trimmedRoot) return ".";
  const prefix = trimmedRoot + "/";
  if (path.startsWith(prefix)) return path.slice(prefix.length);
  return path;
}

function summarizeDiffFiles(files: DiffFile[]): { added: number; deleted: number } {
  let added = 0;
  let deleted = 0;
  for (const f of files) {
    for (const line of f.lines) {
      if (line.kind === "add") added += 1;
      else if (line.kind === "del") deleted += 1;
    }
  }
  return { added, deleted };
}

interface ProcessedLine {
  kind: "add" | "del" | "ctx" | "hunk";
  text: string;
  oldLine?: number;
  newLine?: number;
}

function processLinesWithNumbers(lines: DiffLine[]): ProcessedLine[] {
  const result: ProcessedLine[] = [];
  let oldLine = 1;
  let newLine = 1;
  for (const line of lines) {
    if (line.kind === "ctx" && line.text.startsWith("@@")) {
      const m = line.text.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (m) { oldLine = parseInt(m[1], 10); newLine = parseInt(m[2], 10); }
      result.push({ kind: "hunk", text: line.text });
    } else if (line.kind === "del") {
      result.push({ kind: "del", text: line.text, oldLine: oldLine++ });
    } else if (line.kind === "add") {
      result.push({ kind: "add", text: line.text, newLine: newLine++ });
    } else {
      result.push({ kind: "ctx", text: line.text, oldLine, newLine });
      oldLine++; newLine++;
    }
  }
  return result;
}

/**
 * Whether a diff's line numbers are real file coordinates (issue
 * #416). A selection chip anchors the agent to `path:start-end`, so
 * the numbers must match the file. Unified diffs with numeric
 * `@@ -a,b +c,d @@` headers qualify, and so do whole-file additions
 * (numbering from 1 is correct). A `str_replace` snippet or an
 * `apply_patch` hunk with a bare `@@` header has no offset — its
 * rows would number from 1 regardless of where the edit landed — so
 * those render read-only.
 */
function hasReliableLineNumbers(files: DiffFile[]): boolean {
  return files.every((file) => {
    if (file.lines.length === 0) return true;
    if (file.op === "add" && file.lines.every((line) => line.kind === "add")) {
      return true;
    }
    const first = file.lines[0];
    if (!(first.kind === "ctx" && first.text.startsWith("@@"))) return false;
    return file.lines.every(
      (line) =>
        !(line.kind === "ctx" && line.text.startsWith("@@")) ||
        /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(line.text)
    );
  });
}

function DiffBlock({
  files,
}: {
  files: DiffFile[];
}) {
  // The selection-add callback comes from `SelectionAddContext`
  // (issue #416) — wiring the context once at the top of the
  // timeline avoids prop-drilling through `WorkingChildEvent`,
  // `ToolCallRow`, and the working-block tree.
  const onSelectionAdd = useContext(SelectionAddContext);
  const [expanded, setExpanded] = useState(false);
  const projectRoot = useContext(ProjectRootContext);
  const { added, deleted } = summarizeDiffFiles(files);
  const summary =
    files.length === 1
      ? relativizePath(files[0].path, projectRoot)
      : `${files.length} files changed`;

  return (
    <div className="rounded-md border border-border/30 overflow-hidden">
      <button
        onClick={() => setExpanded(!expanded)}
        className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left min-w-0 hover:bg-muted/40 transition-colors bg-muted/20"
      >
        {expanded ? (
          <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground/60" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground/60" />
        )}
        <span className="min-w-0 truncate font-mono text-xs text-muted-foreground/80">
          {summary}
        </span>
        <span className="shrink-0 font-mono text-xs">
          <span className="text-green-400/90">+{added}</span>{" "}
          <span className="text-red-400/90">-{deleted}</span>
        </span>
      </button>
      {expanded &&
        (onSelectionAdd && hasReliableLineNumbers(files) ? (
          <SelectableDiffView files={files} onSelectionAdd={onSelectionAdd} />
        ) : (
          <DiffView files={files} />
        ))}
    </div>
  );
}

function DiffView({ files }: { files: DiffFile[] }) {
  const projectRoot = useContext(ProjectRootContext);
  return (
    <div className="border-t border-border/30 divide-y divide-border/20">
      {files.map((file, i) => {
        const processed = processLinesWithNumbers(file.lines);
        return (
          <div key={i}>
            {files.length > 1 && (
              <div className="px-3 py-1 bg-muted/10 font-mono text-[10px] text-muted-foreground/50 border-b border-border/20">
                {relativizePath(file.path, projectRoot)}
              </div>
            )}
            {file.lines.length === 0 ? (
              <div className="px-3 py-2 text-xs text-muted-foreground/60">
                Binary or metadata-only change
              </div>
            ) : (
              <div className="overflow-x-auto">
                {processed.map((line, j) => {
                  if (line.kind === "hunk") {
                    return (
                      <div key={j} className="flex bg-blue-950/20 border-y border-blue-900/20 first:border-t-0">
                        <span className="w-9 shrink-0 border-r border-border/20 bg-background/10" />
                        <span className="w-9 shrink-0 border-r border-border/20 bg-background/10" />
                        <span className="px-3 py-0.5 font-mono text-[10px] text-blue-400/50 whitespace-pre">
                          {line.text}
                        </span>
                      </div>
                    );
                  }
                  const isAdd = line.kind === "add";
                  const isDel = line.kind === "del";
                  return (
                    <div key={j} className={`flex min-w-0 ${isAdd ? "bg-green-950/30" : isDel ? "bg-red-950/30" : ""}`}>
                      <span className="w-9 shrink-0 text-right pr-2 py-0.5 select-none font-mono text-[10px] text-muted-foreground/25 border-r border-border/20 bg-background/10">
                        {line.oldLine ?? ""}
                      </span>
                      <span className="w-9 shrink-0 text-right pr-2 py-0.5 select-none font-mono text-[10px] text-muted-foreground/25 border-r border-border/20 bg-background/10">
                        {line.newLine ?? ""}
                      </span>
                      <span className={`pl-2 pr-1 py-0.5 shrink-0 select-none font-mono text-[11px] ${isAdd ? "text-green-400/70" : isDel ? "text-red-400/70" : "text-muted-foreground/30"}`}>
                        {isAdd ? "+" : isDel ? "−" : " "}
                      </span>
                      <span className={`py-0.5 pr-3 whitespace-pre font-mono text-[11px] flex-1 min-w-0 ${isAdd ? "text-green-300/90" : isDel ? "text-red-300/90" : "text-muted-foreground/70"}`}>
                        {line.text}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

const RunDiffCard = memo(function RunDiffCard({
  data,
}: {
  data: Record<string, unknown>;
}) {
  // The selection-add callback comes from `SelectionAddContext`
  // (issue #416). The run-summary card appears after every turn,
  // so it's the primary selection source — the user reviews the
  // agent's edit, clicks the lines that need follow-up, and the
  // chip drops into the composer.
  const onSelectionAdd = useContext(SelectionAddContext);
  const [showAllFiles, setShowAllFiles] = useState(false);
  const projectRoot = useContext(ProjectRootContext);
  const diff = typeof data.diff === "string" ? data.diff : "";
  const files = parseFullGitDiff(diff);
  if (files.length === 0) return null;

  const summary = summarizeDiffFiles(files);
  const added = typeof data.added === "number" ? data.added : summary.added;
  const deleted = typeof data.deleted === "number" ? data.deleted : summary.deleted;
  const filesChanged =
    typeof data.filesChanged === "number" ? data.filesChanged : files.length;
  const visibleFiles = showAllFiles ? files : files.slice(0, 3);
  const hiddenCount = Math.max(0, files.length - visibleFiles.length);

  return (
    <div className="overflow-hidden rounded-md border border-border/60 bg-card">
      <div className="flex items-center gap-2.5 border-b border-border/60 px-3 py-2.5">
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-background">
          <Diff className="h-3.5 w-3.5 text-muted-foreground" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium">
            Edited {filesChanged} file{filesChanged === 1 ? "" : "s"}
          </div>
          <div className="mt-0.5 font-mono text-[11px]">
            <span className="text-green-400/90">+{added}</span>{" "}
            <span className="text-red-400/90">-{deleted}</span>
          </div>
        </div>
      </div>
      <div className="divide-y divide-border/50">
        {visibleFiles.map((file) => (
          <RunDiffFileRow
            key={file.path}
            file={file}
            label={relativizePath(file.path, projectRoot)}
          />
        ))}
        {hiddenCount > 0 && (
          <button
            onClick={() => setShowAllFiles(true)}
            className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-xs transition-colors hover:bg-muted/40"
          >
            <span>Show {hiddenCount} more file{hiddenCount === 1 ? "" : "s"}</span>
            <ChevronDown className="h-3 w-3 text-muted-foreground" />
          </button>
        )}
      </div>
    </div>
  );
});

function RunDiffFileRow({
  file,
  label,
}: {
  file: DiffFile;
  label: string;
}) {
  const onSelectionAdd = useContext(SelectionAddContext);
  const [expanded, setExpanded] = useState(false);
  const fileSummary = summarizeDiffFiles([file]);

  return (
    <div>
      <button
        onClick={() => setExpanded((open) => !open)}
        className="flex w-full cursor-pointer min-w-0 items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-muted/40"
      >
        {expanded ? (
          <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground/60" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground/60" />
        )}
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground/90">
          {label}
        </span>
        <span className="shrink-0 font-mono text-xs">
          <span className="text-green-400/90">+{fileSummary.added}</span>{" "}
          <span className="text-red-400/90">-{fileSummary.deleted}</span>
        </span>
      </button>
      {expanded && (
        <div className="max-h-96 overflow-y-auto border-t border-border/30">
          {onSelectionAdd ? (
            <SelectableDiffView
              files={[file]}
              onSelectionAdd={onSelectionAdd}
            />
          ) : (
            <DiffView files={[file]} />
          )}
        </div>
      )}
    </div>
  );
}

/*
 * Selectable diff view (issue #416).
 *
 * Wraps the per-file rendered diff with line-number click handlers,
 * a per-file selection state, and a floating toolbar that turns the
 * current selection into a mention chip. Used in:
 *
 *   - `DiffBlock` (the agent's per-tool-call diff in the transcript)
 *   - `RunDiffFileRow` (the per-run summary card after a turn)
 *   - `ChangesPanel` (the right-sidebar local/branch diff view)
 *
 * The component owns the selection state; the parent owns the chip
 * stack. The "Add to Chat" action fires `onSelectionAdd` with a fresh
 * `SelectionMention` so the composer can append a chip without the
 * diff component knowing about the composer at all. Adding the chip
 * clears the selection in the diff: the chip in the composer is now
 * the record of it, and the user doesn't have to clear it by hand.
 *
 * Pointer semantics match the issue's UX spec:
 *
 *   - click anywhere on a line selects that line;
 *   - click-and-drag selects every line between the press and the
 *     release (contiguous range);
 *   - shift-click extends the last range to the clicked line;
 *   - cmd/ctrl-click (or drag) adds a non-contiguous range to the
 *     existing selection (the new range joins the per-file range list).
 */
function SelectableDiffView({
  files,
  onSelectionAdd: onSelectionAddProp,
}: {
  files: DiffFile[];
  onSelectionAdd?: (selection: SelectionMention) => void;
}) {
  // Fall back to the context-provided callback when no prop is
  // supplied (issue #416). The context is what wires selection
  // through the deeply nested event timeline; the prop is what the
  // sidebar's `ChangesPanel` uses (it has direct access to the
  // composer's `addSelection`).
  const contextOnSelectionAdd = useContext(SelectionAddContext);
  const onSelectionAdd =
    onSelectionAddProp ?? contextOnSelectionAdd ?? (() => undefined);
  const projectRoot = useContext(ProjectRootContext);
  // `selectionByFile` holds the current gesture. Each file's
  // selection is a list of contiguous ranges of *rendered row
  // indices* (into `processLinesWithNumbers(file.lines)`), not line
  // numbers: in a replacement hunk a deleted old line 10 and an
  // added new line 10 share a number, and keying on the number
  // would select both. Line numbers are derived from the selected
  // rows only when the chip is built. "Add to Chat" turns the union
  // of the ranges into a chip and clears the selection.
  const [selectionByFile, setSelectionByFile] = useState<
    Record<string, RowRange[]>
  >({});
  const processedByPath = useMemo(() => {
    const map = new Map<string, ProcessedLine[]>();
    for (const file of files) {
      map.set(file.path, processLinesWithNumbers(file.lines));
    }
    return map;
  }, [files]);
  // `toolbarFile` is the file path the user last gestured in. The
  // "Add to Chat" toolbar renders inline, right below the last line
  // of that file's most recent range, so the action sits next to
  // the selection (same pattern as GitHub PR review).
  const [toolbarFile, setToolbarFile] = useState<string | null>(null);
  const selectionRef = useRef(selectionByFile);
  selectionRef.current = selectionByFile;

  // Click-and-drag selection. Pressing a line starts a gesture
  // anchored to that line; while the button is held, entering
  // another line of the same file rewrites the gesture's range to
  // span anchor..line. Releasing anywhere ends the gesture (a
  // window-level listener, so releasing outside the diff works).
  // We deliberately do NOT use pointer capture: a captured pointer
  // routes every subsequent event to the pressed row, so the other
  // rows would never see `pointerenter` and the drag would stall on
  // the first line.
  const dragStateRef = useRef<{ filePath: string; anchor: number } | null>(
    null
  );
  const [dragging, setDragging] = useState(false);

  const startGesture = useCallback(
    (
      filePath: string,
      row: number,
      modifiers: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }
    ) => {
      if (row < 0) return;
      // Computed eagerly (not inside a state updater) so the drag
      // anchor is set synchronously, before the next pointer event.
      const current = selectionRef.current[filePath] ?? [];
      let next: RowRange[];
      let anchor = row;
      if (modifiers.shiftKey && current.length > 0) {
        // Extend the last range to include the new row; the far
        // end of that range becomes the drag anchor.
        const last = current[current.length - 1];
        anchor = row >= last.start ? last.start : last.end;
        next = current.slice(0, -1).concat({
          start: Math.min(anchor, row),
          end: Math.max(anchor, row),
        });
      } else if (modifiers.metaKey || modifiers.ctrlKey) {
        // Cmd/Ctrl adds a new (non-contiguous) range. The line
        // ranges are normalized on-chip, so ranges added in random
        // order still produce a stable, sorted, merged token.
        next = [...current, { start: row, end: row }];
      } else {
        // Plain press replaces the file's selection.
        next = [{ start: row, end: row }];
      }
      dragStateRef.current = { filePath, anchor };
      setSelectionByFile((prev) => ({ ...prev, [filePath]: next }));
      setToolbarFile(filePath);
    },
    []
  );

  const onLinePointerDown = useCallback(
    (filePath: string, row: number, event: React.PointerEvent) => {
      if (event.button !== 0) return; // primary button only
      // Prevent the browser's native text selection from fighting
      // the line selection while dragging.
      event.preventDefault();
      setDragging(true);
      startGesture(filePath, row, event);
    },
    [startGesture]
  );

  const onLinePointerEnter = useCallback(
    (filePath: string, row: number) => {
      const drag = dragStateRef.current;
      if (!drag || drag.filePath !== filePath) return;
      if (row < 0) return;
      setSelectionByFile((prev) => {
        const current = prev[filePath] ?? [];
        const range = {
          start: Math.min(drag.anchor, row),
          end: Math.max(drag.anchor, row),
        };
        return { ...prev, [filePath]: current.slice(0, -1).concat(range) };
      });
    },
    []
  );

  useEffect(() => {
    if (!dragging) return;
    const end = () => {
      dragStateRef.current = null;
      setDragging(false);
    };
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    return () => {
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
    };
  }, [dragging]);

  // Keyboard activation of the gutter buttons (Enter/Space). Mouse
  // clicks are already handled by `onLinePointerDown`; a keyboard
  // "click" has `detail === 0`, which is how we tell them apart.
  const onGutterKeyboardClick = useCallback(
    (filePath: string, row: number, event: React.MouseEvent) => {
      if (event.detail !== 0) return;
      startGesture(filePath, row, event);
      dragStateRef.current = null;
    },
    [startGesture]
  );

  const clearFileSelection = useCallback((filePath: string) => {
    setSelectionByFile((prev) => {
      if (!(filePath in prev)) return prev;
      const next = { ...prev };
      delete next[filePath];
      return next;
    });
    setToolbarFile((current) => (current === filePath ? null : current));
  }, []);

  const buildSelectionForFile = useCallback(
    (filePath: string, rowRanges: RowRange[]): SelectionMention | null => {
      const processed = processedByPath.get(filePath);
      if (!processed) return null;
      const ranges = rowsToLineRanges(processed, rowRanges);
      if (!ranges) return null;
      // Capture the snippet client-side. The preview is the joined
      // text of exactly the selected rows, in display order, so the
      // backend can include selection text in the prompt even when
      // the file no longer exists on disk (deletion diffs). Line
      // text is whatever the diff renderer showed, not the
      // post-edit source — a chip captured on a deletion diff
      // intentionally records the snippet that "used to exist".
      const selectedLines = processed
        .filter((line, j) => line.kind !== "hunk" && isRowSelected(rowRanges, j))
        .map((line) => line.text);
      const preview = truncatePreview(selectedLines.join("\n"));
      return { path: filePath, ranges, preview };
    },
    [processedByPath]
  );

  const onAddToChat = useCallback(
    (filePath: string) => {
      const ranges = selectionByFile[filePath];
      if (!ranges) return;
      const selection = buildSelectionForFile(filePath, ranges);
      if (!selection) return;
      onSelectionAdd(selection);
      clearFileSelection(filePath);
    },
    [selectionByFile, buildSelectionForFile, onSelectionAdd, clearFileSelection]
  );

  return (
    <div className="border-t border-border/30 divide-y divide-border/20">
      {files.map((file, i) => {
        const processed =
          processedByPath.get(file.path) ?? processLinesWithNumbers(file.lines);
        const fileRanges = selectionByFile[file.path] ?? [];
        const showToolbar =
          !dragging && toolbarFile === file.path && fileRanges.length > 0;
        // Anchor the toolbar under the last row of the most recent
        // range (ranges are row indices, so this is just its end).
        const lastRange = fileRanges[fileRanges.length - 1];
        const toolbarIndex = showToolbar && lastRange ? lastRange.end : -1;
        const toolbarLineRanges = showToolbar
          ? rowsToLineRanges(processed, fileRanges)
          : null;
        return (
          <div key={i}>
            {files.length > 1 && (
              <div className="px-3 py-1 bg-muted/10 font-mono text-[10px] text-muted-foreground/50 border-b border-border/20">
                {relativizePath(file.path, projectRoot)}
              </div>
            )}
            {file.lines.length === 0 ? (
              <div className="px-3 py-2 text-xs text-muted-foreground/60">
                Binary or metadata-only change
              </div>
            ) : (
              <>
                <div className="overflow-x-auto">
                  {processed.map((line, j) => {
                    if (line.kind === "hunk") {
                      return (
                        <div
                          key={j}
                          className="flex bg-blue-950/20 border-y border-blue-900/20 first:border-t-0"
                        >
                          <span className="w-9 shrink-0 border-r border-border/20 bg-background/10" />
                          <span className="w-9 shrink-0 border-r border-border/20 bg-background/10" />
                          <span className="px-3 py-0.5 font-mono text-[10px] text-blue-400/50 whitespace-pre">
                            {line.text}
                          </span>
                        </div>
                      );
                    }
                    const isAdd = line.kind === "add";
                    const isDel = line.kind === "del";
                    // Deleted rows are numbered by the old file, added
                    // and context rows by the new one (what the user sees
                    // in the right gutter). Selection itself is by row, so
                    // an old and a new line sharing a number stay distinct.
                    const lineNumber = rowLineNumber(line);
                    const isSelected = isRowSelected(fileRanges, j);
                    return (
                      <Fragment key={j}>
                      <div
                        data-line-number={lineNumber}
                        onPointerDown={(e) =>
                          lineNumber !== undefined &&
                          onLinePointerDown(file.path, j, e)
                        }
                        onPointerEnter={() =>
                          lineNumber !== undefined &&
                          onLinePointerEnter(file.path, j)
                        }
                        title={
                          lineNumber === undefined
                            ? undefined
                            : `Click to select line ${lineNumber}; drag to select a range`
                        }
                        className={`flex min-w-0 relative cursor-pointer select-none hover:bg-primary/10 ${isAdd ? "bg-green-950/30" : isDel ? "bg-red-950/30" : ""} ${isSelected ? "ring-1 ring-primary/60 ring-inset bg-primary/15" : ""}`}
                      >
                        <button
                          type="button"
                          onClick={(e) =>
                            lineNumber !== undefined &&
                            onGutterKeyboardClick(file.path, j, e)
                          }
                          className="w-9 shrink-0 text-right pr-2 py-0.5 select-none font-mono text-[10px] text-muted-foreground/40 hover:bg-primary/20 hover:text-primary border-r border-border/20 bg-background/10"
                          aria-label={`Select line ${lineNumber}`}
                        >
                          {line.oldLine ?? ""}
                        </button>
                        <button
                          type="button"
                          onClick={(e) =>
                            lineNumber !== undefined &&
                            onGutterKeyboardClick(file.path, j, e)
                          }
                          className="w-9 shrink-0 text-right pr-2 py-0.5 select-none font-mono text-[10px] text-muted-foreground/40 hover:bg-primary/20 hover:text-primary border-r border-border/20 bg-background/10"
                          aria-label={`Select line ${lineNumber}`}
                        >
                          {line.newLine ?? ""}
                        </button>
                        <span
                          className={`pl-2 pr-1 py-0.5 shrink-0 select-none font-mono text-[11px] ${isAdd ? "text-green-400/70" : isDel ? "text-red-400/70" : "text-muted-foreground/30"}`}
                        >
                          {isAdd ? "+" : isDel ? "−" : " "}
                        </span>
                        <span
                          className={`py-0.5 pr-3 whitespace-pre font-mono text-[11px] flex-1 min-w-0 ${isAdd ? "text-green-300/90" : isDel ? "text-red-300/90" : "text-muted-foreground/70"}`}
                        >
                          {line.text}
                        </span>
                      </div>
                      {j === toolbarIndex && (
                        // Contextual "Add to Chat" toolbar (issue #416),
                        // rendered inline under the selection. `sticky
                        // left-0` keeps it in view when the diff is
                        // scrolled horizontally.
                        <div
                          data-testid="diff-selection-toolbar"
                          className="sticky left-0 w-fit py-1 pl-[4.5rem]"
                        >
                          <div className="flex items-center gap-2 rounded-md border border-border bg-popover px-2 py-1 shadow-md">
                            <span className="font-mono text-[10px] text-muted-foreground">
                              {(toolbarLineRanges ?? [])
                                .map((range) =>
                                  range.start === range.end
                                    ? `${range.side === "old" ? "Old " : ""}L${range.start}`
                                    : `${range.side === "old" ? "Old " : ""}L${range.start}-${range.end}`,
                                )
                                .join(", ")}
                            </span>
                            <button
                              type="button"
                              onClick={() => onAddToChat(file.path)}
                              data-testid="diff-selection-comment"
                              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium text-popover-foreground hover:bg-accent"
                            >
                              <MessageSquare className="h-3 w-3" />
                              Add to Chat
                            </button>
                            <button
                              type="button"
                              onClick={() => clearFileSelection(file.path)}
                              aria-label="Clear selection"
                              className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </div>
                        </div>
                      )}
                      </Fragment>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

const COMPOSER_MAX_LINES = 5;
const TERMINAL_TABS_POLL_INTERVAL_MS = 2000;
const TERMINAL_TABS_POLL_ERROR_BACKOFF_MS = 10000;
const DEFAULT_TERMINAL_ID = "default";

const DEFAULT_TERMINAL_TAB: TerminalTab = {
  id: DEFAULT_TERMINAL_ID,
  label: "Terminal 1",
};

function buildTerminalStorageKey(projectId: string, worktreeId?: string): string {
  return `terminalTabs:${projectId}:${worktreeId ?? "main"}`;
}

function normalizeTerminalTabs(value: unknown): TerminalTab[] {
  if (!Array.isArray(value)) return [DEFAULT_TERMINAL_TAB];
  const seen = new Set<string>();
  const tabs = value
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      const raw = item as Record<string, unknown>;
      const id = typeof raw.id === "string" ? raw.id.trim() : "";
      const label = typeof raw.label === "string" ? raw.label.trim() : "";
      if (!id || !label || seen.has(id) || !/^[a-zA-Z0-9._-]+$/.test(id)) return null;
      seen.add(id);
      return { id, label };
    })
    .filter((tab): tab is TerminalTab => Boolean(tab));

  return tabs.length > 0 ? tabs : [DEFAULT_TERMINAL_TAB];
}

function terminalTabsEqual(a: TerminalTab[], b: TerminalTab[]): boolean {
  return (
    a.length === b.length &&
    a.every((tab, index) => tab.id === b[index]?.id && tab.label === b[index]?.label)
  );
}

function mergeTerminalTabs(a: TerminalTab[], b: TerminalTab[]): TerminalTab[] {
  const seen = new Set<string>();
  return [...a, ...b].filter((tab) => {
    if (seen.has(tab.id)) return false;
    seen.add(tab.id);
    return true;
  });
}

function loadStoredTerminals(projectId: string, worktreeId?: string): {
  tabs: TerminalTab[];
  activeId: string;
} {
  if (typeof window === "undefined") {
    return { tabs: [DEFAULT_TERMINAL_TAB], activeId: DEFAULT_TERMINAL_ID };
  }

  try {
    const raw = window.localStorage.getItem(buildTerminalStorageKey(projectId, worktreeId));
    if (!raw) return { tabs: [DEFAULT_TERMINAL_TAB], activeId: DEFAULT_TERMINAL_ID };
    const parsed = JSON.parse(raw) as { tabs?: unknown; activeId?: unknown };
    const tabs = normalizeTerminalTabs(parsed.tabs);
    const activeId =
      typeof parsed.activeId === "string" && tabs.some((tab) => tab.id === parsed.activeId)
        ? parsed.activeId
        : tabs[0].id;
    return { tabs, activeId };
  } catch {
    return { tabs: [DEFAULT_TERMINAL_TAB], activeId: DEFAULT_TERMINAL_ID };
  }
}

function makeTerminalId(): string {
  return makeClientId("terminal");
}

function getRunStatusText(
  stopReason: "completed" | "max_iterations" | string,
  status: "completed" | "max_iterations"
) {
  if (status === "max_iterations" || stopReason === "max_turns") {
    return "Paused after a long run. You can keep going with a follow-up message.";
  }

  return "Done.";
}

function getLatestPendingUserInputRequest(
  events: AgentEvent[]
): { eventId: string; questions: UserInputQuestion[] } | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event.type === "user_input_response") return null;
    if (event.type === "user_input_requested") {
      const questions =
        ((event.data.questions as UserInputQuestion[] | undefined) ?? []).filter(
          Boolean
        );
      return questions.length > 0 ? { eventId: event.id, questions } : null;
    }
  }

  return null;
}

type EventRenderItem =
  | { kind: "working_group"; key: string; events: AgentEvent[] }
  | { kind: "event"; key: string; event: AgentEvent };

type StreamRenderItem =
  | { kind: "working_group"; key: string; items: StreamItem[]; startIndex: number }
  | { kind: "item"; key: string; item: StreamItem; index: number };

interface QueuedStreamStart {
  message: string;
  pendingVisibleMessage: string;
  modeOverride?: "default" | "plan";
  resumeSessionId?: string;
}

const WORKING_EVENT_TYPES = new Set([
  "tool_call",
  "tool_result",
  "assistant_reasoning",
  "assistant.reasoning",
  "plan_updated",
  "plan_delta",
  "policy_decision",
  "thread_status",
]);

const WORKING_STREAM_TYPES = new Set([
  "tool_call",
  "tool_result",
  "reasoning",
  "plan_updated",
  "plan_delta",
  "thread_status",
  // `run_idle` is an in-memory liveness ping (issue #386). It
  // groups with the working spinner so consecutive pings do not
  // create an unbounded list of stream items while the agent
  // sits idle on a long synchronous tool call.
  "run_idle",
]);
const EMPTY_STREAM_ITEMS: StreamItem[] = [];

function isWorkingEvent(event: AgentEvent): boolean {
  return WORKING_EVENT_TYPES.has(event.type);
}

function isWorkingStreamItem(item: StreamItem): boolean {
  return WORKING_STREAM_TYPES.has(item.type);
}

/**
 * True when an `assistant_response` event will actually render an
 * `AssistantBlock` — i.e. it carries at least one non-empty `text`
 * content block. Reasoning-only responses render a `ReasoningBlock`
 * and no action row, so they can't host the branch icon. Mirrors the
 * text extraction in `EventBlock`; keep the two in step.
 */
function assistantResponseHasText(event: AgentEvent): boolean {
  const content = event.data?.content;
  if (!Array.isArray(content)) return false;
  return (content as Array<{ type?: unknown; text?: unknown; content?: unknown }>)
    .filter((block) => block.type === "text")
    .some((block) => normalizeMarkdownText(block.text ?? block.content).length > 0);
}

function groupEventsForRender(events: AgentEvent[]): EventRenderItem[] {
  const result: EventRenderItem[] = [];
  let group: AgentEvent[] = [];

  const flush = () => {
    if (group.length === 0) return;
    result.push({
      kind: "working_group",
      key: `working-group-${group[0].id}`,
      events: group,
    });
    group = [];
  };

  for (const event of events) {
    if (isWorkingEvent(event)) {
      group.push(event);
    } else {
      flush();
      result.push({ kind: "event", key: transcriptEventKey(event), event });
    }
  }
  flush();
  return result;
}

function groupStreamItemsForRender(items: StreamItem[]): StreamRenderItem[] {
  const result: StreamRenderItem[] = [];
  let group: StreamItem[] = [];
  let groupStart = 0;

  const flush = () => {
    if (group.length === 0) return;
    result.push({
      kind: "working_group",
      key: `stream-working-group-${groupStart}`,
      items: group,
      startIndex: groupStart,
    });
    group = [];
  };

  items.forEach((item, index) => {
    if (isWorkingStreamItem(item)) {
      if (group.length === 0) groupStart = index;
      group.push(item);
    } else {
      flush();
      result.push({ kind: "item", key: `stream-${index}`, item, index });
    }
  });
  flush();
  return result;
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) ms = 0;
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function WorkingShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-lg bg-muted/30 overflow-hidden">
      {children}
    </div>
  );
}

function WorkingBlock({
  startMs,
  endMs,
  live,
  stepCount,
  children,
}: {
  startMs: number;
  endMs?: number;
  live?: boolean;
  stepCount: number;
  children: React.ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!live) return;
    const interval = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, [live]);

  const elapsed = (live ? now : endMs ?? now) - startMs;
  const stepLabel = stepCount > 0 ? ` · ${stepCount} step${stepCount === 1 ? "" : "s"}` : "";

  return (
    <div className="rounded-lg bg-muted/30 overflow-hidden">
      <button
        onClick={() => setExpanded(!expanded)}
        className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left hover:bg-muted/50 transition-colors"
      >
        {expanded ? (
          <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground/60" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground/60" />
        )}
        {live ? (
          <Loader2 className="h-3 w-3 shrink-0 animate-spin text-muted-foreground/60" />
        ) : null}
        <span className="text-xs text-muted-foreground">
          {live ? "Working for" : "Worked for"} {formatDuration(elapsed)}
          {stepLabel}
        </span>
      </button>
      {expanded && (
        <div className="border-t border-border/30 py-1">
          {children}
        </div>
      )}
    </div>
  );
}

/**
 * Label for a settled tool approval. Anita can settle a card non-interactively
 * (the run was cancelled, the approval callback threw, or a parent closed
 * stdin), so the `reason` distinguishes those from a user clicking Deny. Shared
 * by the persisted-event renderer and the live stream-item renderer.
 */
function toolApprovalResponseLabel(
  decision: ToolApprovalDecision | undefined,
  reason: string | undefined,
  ruleName?: unknown
): string {
  if (decision === "deny") {
    if (reason === "eof") return "Denied (process ended)";
    if (reason === "aborted") return "Cancelled";
    if (reason === "error") return "Denied (approval error)";
    return "Denied";
  }
  if (decision === "always_allow") {
    const name = typeof ruleName === "string" ? ruleName.trim() : "";
    return name ? `Allowed for this session — ${name}` : "Allowed for this session";
  }
  return "Allowed this once";
}

const EventBlock = memo(function EventBlock({
  event,
  copiedId,
  onCopy,
  onBranch,
  branching,
  hiddenPendingUserInputEventId,
}: {
  event: AgentEvent;
  copiedId: string | null;
  onCopy: (e: AgentEvent) => void;
  /** Branch-from-here callback. Only the last assistant block of
   *  each turn receives this — see `branchableEventKeys` in
   *  SessionView. Called with this event's id so the branch ends at
   *  this response rather than at the end of the conversation. */
  onBranch?: (upToEventId?: string) => void;
  /** True while a branch request is in flight — disables the
   *  branch icon to prevent double-clicks. */
  branching?: boolean;
  hiddenPendingUserInputEventId?: string | null;
}) {
  const [expanded, setExpanded] = useState(false);
  const data = event.data;

  // user_message: show as chat bubble. If one or more skills were active,
  // render a `Skill: <name>` badge per marker (in declaration order) and
  // strip the leading `[/skill: name]` chain from the visible text.
  // Mention chips are restored from the deterministic
  // `<mentions>...</mentions>` block the backend prepends to the
  // persisted history (issue #312): the same block re-parses on reload
  // so the bubble mirrors the chips the user saw in the composer.
  if (event.type === "user_message" && data.text) {
    const attachments = (data.attachments as SessionAttachment[] | undefined) ?? [];
    const rawText = normalizeMarkdownText(data.text);
    // The server persists the `<mentions>...</mentions>` block BEFORE
    // the skill markers, so the raw text starts with `<mentions>` for
    // any turn that combined both. The marker parsers are
    // position-agnostic only within their own leading pattern: a
    // `<mentions>...[/skill: x]` payload would never match
    // `parseSkillMarkers` (no leading `[/skill:`), and after
    // stripping the mention block the skill marker would leak into
    // the visible text. Parse the mention block first, then the
    // skill markers.
    //
    // The same ordering applies to the `<selections>...</selections>`
    // block (issue #416) — selections come after mentions in the
    // persisted history, and the bubble re-renders the chip strip
    // from this block so the user sees the same chips on reload
    // that they saw in the composer.
    const { mentions, text: afterMentions } = parseMentionBlock(rawText);
    const { selections, text: withoutMentions } = parseSelectionBlock(afterMentions);
    const { skillNames, text: visibleText } = parseSkillMarkers(withoutMentions);
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%]">
          <AttachmentStrip attachments={attachments} />
          <div className="rounded-2xl bg-secondary px-4 py-3 text-sm">
            {skillNames.length > 0 && (
              <div className="mb-1.5 flex flex-wrap justify-end gap-1">
                {skillNames.map((skillName, index) => (
                  <span
                    key={`${skillName}-${index}`}
                    className="inline-flex items-center gap-1 rounded-full border border-border/60 bg-background/70 px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                  >
                    <Sparkles className="h-3 w-3 text-primary" />
                    <span>Skill: {skillName}</span>
                  </span>
                ))}
              </div>
            )}
            {mentions.length > 0 && (
              <div className="mb-1.5 flex flex-wrap justify-end gap-1">
                {mentions.map((mention, index) => (
                  <span
                    key={`${mention.path}-${index}`}
                    className="inline-flex items-center gap-1 rounded-full border border-border/60 bg-background/70 px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                    title={`${mention.type}: ${mention.path}`}
                  >
                    {mention.type === "directory" ? (
                      <Folder className="h-3 w-3 text-primary" />
                    ) : (
                      <FileCode className="h-3 w-3 text-primary" />
                    )}
                    <span className="font-mono">@{mention.path}</span>
                  </span>
                ))}
              </div>
            )}
            {selections.length > 0 && (
              <div
                className="mb-1.5 flex flex-wrap justify-end gap-1"
                data-testid="bubble-selections"
              >
                {selections.map((selection, index) => {
                  const token = formatSelectionToken(
                    selection.path,
                    selection.ranges,
                  );
                  const label = token ?? selection.path;
                  return (
                    <span
                      key={`${label}-${index}`}
                      className="inline-flex items-center gap-1 rounded-full border border-primary/40 bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-foreground"
                      title={label}
                    >
                      <Diff className="h-3 w-3 text-primary" />
                      <span className="font-mono">{label}</span>
                    </span>
                  );
                })}
              </div>
            )}
            <CollapsibleUserMessage text={visibleText} />
          </div>
        </div>
      </div>
    );
  }

  // assistant_response: render markdown
  if (event.type === "assistant_response") {
    const content = Array.isArray(data.content)
      ? (data.content as Array<{ type?: unknown; text?: unknown; content?: unknown }>)
      : [];
    const reasoningText = content
      ?.filter((b) => b.type === "reasoning")
      .map((b) => normalizeMarkdownText(b.text ?? b.content))
      .filter(Boolean)
      .join("\n");
    const text = content
      ?.filter((b) => b.type === "text")
      .map((b) => normalizeMarkdownText(b.text ?? b.content))
      .filter(Boolean)
      .join("\n");
    if (!reasoningText && !text) return null;
    return (
      <div className="space-y-3">
        {reasoningText ? <ReasoningBlock text={reasoningText} /> : null}
        {text ? (
          <AssistantBlock
            text={text}
            copiedId={copiedId === event.id ? event.id : null}
            onCopy={() => onCopy(event)}
            onBranch={onBranch ? () => onBranch(event.id) : undefined}
            branching={branching}
          />
        ) : null}
      </div>
    );
  }

  if (event.type === "run_diff") {
    // `RunDiffCard` reads the selection-add callback from
    // `SelectionAddContext` (issue #416).
    return <RunDiffCard data={data} />;
  }

  // Working-group events are rendered inside WorkingBlock at the parent level.
  if (isWorkingEvent(event)) {
    return null;
  }

  // Skill metadata events emitted by the agent CLI (e.g. Anita's
  // `skills_loaded`) are pure bookkeeping. The user already gets a
  // `Skill: <name>` badge on the matching user message bubble, so
  // rendering the raw JSON here would just show the skill body again.
  if (event.type === "skills_loaded") {
    return null;
  }
  // Silence unused-warning suppression (expanded used by fallback case below).
  void expanded;

  if (event.type === "user_input_requested") {
    if (hiddenPendingUserInputEventId === event.id) return null;
    const questions = ((data.questions as UserInputQuestion[] | undefined) ?? []).filter(Boolean);
    if (questions.length === 0) return null;
    return <UserInputRequestedBlock questions={questions} />;
  }

  // A pending approval renders interactively from the bottom action area (see
  // `pendingToolApproval`); the persisted request itself is not shown inline.
  if (event.type === "tool_approval_requested") {
    return null;
  }

  if (event.type === "tool_approval_response") {
    const decision = data.decision as ToolApprovalDecision | undefined;
    const reason = data.reason as string | undefined;
    const label = toolApprovalResponseLabel(decision, reason, data.ruleName);
    return (
      <div className="flex items-center gap-2 py-1 text-xs text-muted-foreground">
        <div className="h-px flex-1 bg-border" />
        <span>{label}</span>
        <div className="h-px flex-1 bg-border" />
      </div>
    );
  }

  // branch_marker: the "this conversation was branched from X"
  // breadcrumb the branch route writes (issue #382). Rendered as a
  // divider rather than a chat bubble — the user never sent it, and
  // showing it as their message is what made branched sessions look
  // like they opened with a message nobody typed. The link resolves
  // the source's current title and navigates in-app.
  if (event.type === "branch_marker") {
    const sourceUri =
      typeof data.sourceUri === "string" ? data.sourceUri : "";
    const linkTarget = parseControllerUri(sourceUri);
    return (
      <div className="flex items-center gap-2 py-1 text-xs text-muted-foreground">
        <div className="h-px flex-1 bg-border" />
        <span className="flex items-center gap-1">
          Branched from
          {linkTarget ? (
            <ControllerConversationLink
              href={sourceUri}
              linkTarget={linkTarget}
              className="underline underline-offset-2 hover:text-foreground"
            />
          ) : (
            <span>a deleted conversation</span>
          )}
        </span>
        <div className="h-px flex-1 bg-border" />
      </div>
    );
  }

  // session_start / session_end: compact
  if (event.type === "session_start" || event.type === "session_end") {
    return (
      <div className="flex items-center gap-2 py-1">
        <div className="h-px flex-1 bg-border" />
        <span className="text-xs text-muted-foreground">{event.type.replace("_", " ")}</span>
        <div className="h-px flex-1 bg-border" />
      </div>
    );
  }

  // error
  if (event.type === "error") {
    const msg =
      (data.message as string) ?? (data.text as string) ?? JSON.stringify(data);
    return <ErrorBlock text={msg} />;
  }

  // run_cancelled: same soft, non-error indicator as the live SSE
  // path so reloads and `fetchEvents()` replays don't fall through
  // to the generic expandable card fallback (see issue #94 follow-up).
  if (event.type === "run_cancelled") {
    const reason =
      typeof data.reason === "string" && data.reason.trim() ? data.reason : "";
    return <CancelledBlock reason={reason} />;
  }

  // Fallback: generic expandable
  return (
    <div className="rounded-lg border border-border bg-card">
      <button
        onClick={() => setExpanded(!expanded)}
        className="flex w-full items-center gap-2 p-3 text-left"
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        )}
        <Badge variant="secondary" className="shrink-0 text-[10px]">
          {event.type}
        </Badge>
      </button>
      {expanded && (
        <pre className="border-t border-border px-4 py-3 text-xs text-muted-foreground font-mono whitespace-pre-wrap overflow-x-auto">
          {JSON.stringify(data, null, 2)}
        </pre>
      )}
    </div>
  );
});

// Resolved `controller://` link titles, cached by session id so repeated
// links in a transcript (and re-renders) don't refetch. `null` records a
// session that has no title / couldn't be resolved.
const sessionTitleCache = new Map<string, string | null>();

/*
 * Resolve the current title of the session a `controller://` link points at.
 * Returns null while loading, when the session has no title, or on failure —
 * callers fall back to a neutral label.
 */
function useSessionTitle(target: ControllerLinkTarget): string | null {
  const { sessionId } = target;
  const [title, setTitle] = useState<string | null>(
    () => sessionTitleCache.get(sessionId) ?? null
  );

  useEffect(() => {
    if (sessionTitleCache.has(sessionId)) {
      setTitle(sessionTitleCache.get(sessionId) ?? null);
      return;
    }
    let cancelled = false;
    fetchSessionTitle(target.projectId, sessionId, target.worktreeId).then(
      (resolved) => {
        sessionTitleCache.set(sessionId, resolved);
        if (!cancelled) setTitle(resolved);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [sessionId, target.projectId, target.worktreeId]);

  return title;
}

/*
 * A clickable `controller://` link. Shows the referenced session's title
 * (resolved lazily) with a neutral "conversation" fallback while loading or
 * when the session has none, and navigates in-app on click. The full URI is
 * kept as the hover title.
 */
function ControllerConversationLink({
  href,
  linkTarget,
  ...props
}: React.AnchorHTMLAttributes<HTMLAnchorElement> & {
  linkTarget: ControllerLinkTarget;
}) {
  const openConversation = useContext(OpenConversationContext);
  const title = useSessionTitle(linkTarget);

  return (
    <a
      href={href}
      title={href}
      {...props}
      onClick={(event) => {
        event.preventDefault();
        if (openConversation) {
          openConversation(linkTarget);
        } else {
          toast.error("Conversation links are not available in this view");
        }
      }}
    >
      <MessageSquare className="inline-block h-3 w-3 align-[-0.125em]" />{" "}
      {title || "conversation"}
    </a>
  );
}

function MarkdownLink({
  children,
  href,
  ...props
}: React.AnchorHTMLAttributes<HTMLAnchorElement>) {
  const openSourceReference = useContext(OpenSourceReferenceContext);

  const conversationTarget = parseControllerUri(href);
  if (conversationTarget) {
    return (
      <ControllerConversationLink href={href} linkTarget={conversationTarget} {...props} />
    );
  }

  const sourceReference = parseLocalCodeReference(href);

  if (!sourceReference) {
    return (
      <a href={href} target="_blank" rel="noopener noreferrer" {...props}>
        {children}
      </a>
    );
  }

  return (
    <a
      href={href}
      {...props}
      onClick={(event) => {
        event.preventDefault();
        if (openSourceReference) {
          openSourceReference({
            ...sourceReference,
            label: typeof children === "string" ? children : href ?? sourceReference.path,
          });
        } else {
          toast.error("Source links are not available in this view");
        }
      }}
    >
      {children}
    </a>
  );
}

const markdownComponents = {
  img: MarkdownImage,
  a: MarkdownLink,
};

const PreviewUrlActions = memo(function PreviewUrlActions({ content }: { content: string }) {
  const preview = usePreviewActions();
  const urls = useMemo(() => extractPreviewUrls(content), [content]);

  if (!preview.available || urls.length === 0) return null;

  return (
    <div className="flex flex-wrap gap-1.5 px-4 pb-2">
      {urls.map((url) => (
        <button
          key={url}
          type="button"
          onClick={() => preview.open(url)}
          className="inline-flex max-w-full items-center gap-1.5 rounded border border-border bg-background/70 px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          title={url}
        >
          <Globe2 className="h-3 w-3 shrink-0" />
          <span className="min-w-0 truncate">Open Preview</span>
          <span className="max-w-48 truncate font-mono text-[10px] text-muted-foreground/70">
            {url}
          </span>
        </button>
      ))}
    </div>
  );
});

const AssistantBlock = memo(function AssistantBlock({
  text,
  copiedId,
  onCopy,
  onBranch,
  branching,
  children,
}: {
  text: unknown;
  /** id of the AgentEvent this assistant turn corresponds to.
   *  When it matches, the copy button swaps its icon from Copy to
   *  Check for visual feedback. */
  copiedId?: string | null;
  /** Click handler for the copy button. Parent wires it to copy
   *  the assistant message's text (or JSON). */
  onCopy?: () => void;
  /** Click handler for the branch button. Only supplied for the
   *  last assistant block of a turn, so the icon reads as an
   *  end-of-response action rather than a per-paragraph one. Copy,
   *  by contrast, is per-paragraph and is wired on every block. */
  onBranch?: () => void;
  /** True while a branch request is in flight — disables the branch
   *  icon to prevent double-clicks. */
  branching?: boolean;
}) {
  const normalizedText = normalizeMarkdownText(text);
  const showActionRow = Boolean(onCopy || onBranch);
  return (
    <div className="space-y-2">
      <div className="prose prose-invert prose-sm min-w-0 max-w-none overflow-x-auto break-words">
        <ReactMarkdown components={markdownComponents} remarkPlugins={remarkPlugins} urlTransform={controllerUrlTransform}>
          {normalizedText}
        </ReactMarkdown>
      </div>
      {showActionRow ? (
        <div className="flex items-center gap-1 text-muted-foreground">
          {onCopy ? (
            <button
              type="button"
              onClick={onCopy}
              className="flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors hover:bg-muted/60 hover:text-foreground"
              title="Copy message"
            >
              {copiedId ? (
                <Check className="h-3.5 w-3.5" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
            </button>
          ) : null}
          {onBranch ? (
            <button
              type="button"
              onClick={onBranch}
              disabled={branching}
              className="flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors hover:bg-muted/60 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
              title={
                branching
                  ? "Branching conversation…"
                  : "Branch from here into a new session"
              }
            >
              {branching ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <GitFork className="h-3.5 w-3.5" />
              )}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

const ReasoningBlock = memo(function ReasoningBlock({ text }: { text: unknown }) {
  const [expanded, setExpanded] = useState(false);
  const normalizedText = normalizeMarkdownText(text);
  const preview = normalizedText.replace(/\s+/g, " ").trim();

  return (
    <div>
      <button
        onClick={() => setExpanded(!expanded)}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left min-w-0 hover:bg-muted/50 transition-colors"
      >
        {expanded ? (
          <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground/60" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground/60" />
        )}
        <span className="shrink-0 text-xs text-muted-foreground/80">
          thought
        </span>
        {!expanded && preview && (
          <span className="min-w-0 truncate text-xs text-muted-foreground/60">
            {preview.slice(0, 120)}
            {preview.length > 120 ? "..." : ""}
          </span>
        )}
      </button>
      {expanded && (
        <div className="px-4 py-2 bg-background/30">
          <div className="prose prose-invert prose-sm min-w-0 max-w-none overflow-x-auto break-words text-muted-foreground/80 text-[13px]">
            <ReactMarkdown components={markdownComponents} remarkPlugins={remarkPlugins} urlTransform={controllerUrlTransform}>
              {normalizedText}
            </ReactMarkdown>
          </div>
        </div>
      )}
    </div>
  );
});

const BrowserToolRow = memo(function BrowserToolRow({ call }: { call: BrowserToolCall }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div>
      <button
        onClick={() => setExpanded(!expanded)}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left min-w-0 hover:bg-muted/50 transition-colors"
      >
        {expanded ? (
          <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground/60" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground/60" />
        )}
        <Globe2 className="h-3 w-3 shrink-0 text-primary/80" />
        <span className="shrink-0 font-mono text-xs text-muted-foreground/80">Browser</span>
        <span className="min-w-0 truncate text-xs text-muted-foreground/60">
          {call.summary}
        </span>
      </button>
      {expanded && (
        <pre className="px-4 py-2 text-[11px] text-muted-foreground/80 font-mono whitespace-pre-wrap overflow-x-auto bg-background/30">
          {call.raw}
        </pre>
      )}
    </div>
  );
});

const ToolCallRow = memo(function ToolCallRow({
  input,
  inputPreview,
  tool,
}: {
  input?: Record<string, unknown>;
  inputPreview: string;
  tool: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const toolLabel = truncateInlineText(tool, 80);
  const browserCall = parseBrowserToolCall(input);
  const diffFiles = parseDiffFromToolCall(tool, input);
  const hasDiff = diffFiles.length > 0;

  if (browserCall) {
    return <BrowserToolRow call={browserCall} />;
  }

  if (hasDiff) {
    // `DiffBlock` reads the selection-add callback from context
    // (issue #416) — see `SelectionAddContext`. This avoids
    // prop-drilling through `WorkingChildEvent`,
    // `WorkingChildStreamItem`, and the event-timeline tree.
    return <DiffBlock files={diffFiles} />;
  }

  return (
    <div>
      <button
        onClick={() => setExpanded(!expanded)}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left min-w-0 hover:bg-muted/50 transition-colors"
      >
        {expanded ? (
          <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground/60" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground/60" />
        )}
        <span
          className="min-w-0 max-w-60 truncate font-mono text-xs text-muted-foreground/80"
          title={tool}
        >
          {toolLabel}
        </span>
        {!expanded && inputPreview && (
          <span className="min-w-0 truncate text-xs text-muted-foreground/60">
            {inputPreview}
          </span>
        )}
      </button>
      {expanded && input && (
        <pre className="px-4 py-2 text-[11px] text-muted-foreground/80 font-mono whitespace-pre-wrap overflow-x-auto bg-background/30">
          {JSON.stringify(input, null, 2)}
        </pre>
      )}
    </div>
  );
});

const ToolResultRow = memo(function ToolResultRow({
  content,
  isError,
  isLong,
  tool,
}: {
  content: string;
  isError: boolean;
  isLong: boolean;
  tool?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const toolLabel = tool ? truncateInlineText(tool, 80) : null;

  const t = tool?.toLowerCase();
  const isFileChangeResult = t === "filechange" || t === "file_change";
  if (isFileChangeResult) {
    try {
      const files = parseFileChangeDiff(JSON.parse(content) as Record<string, unknown>);
      if (files.some((f) => f.lines.length > 0)) return null;
    } catch {
      // Fall through to default rendering if content isn't parseable.
    }
  }

  const collapsedPreview = content.slice(0, 120) + (isLong ? "..." : "");

  return (
    <div>
      <button
        onClick={() => setExpanded(!expanded)}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left min-w-0 hover:bg-muted/50 transition-colors"
      >
        {expanded ? (
          <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground/60" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground/60" />
        )}
        <span
          className={`shrink-0 text-[10px] leading-none ${
            isError ? "text-red-400/80" : "text-muted-foreground/50"
          }`}
        >
          {isError ? "✗" : "↳"}
        </span>
        {tool && toolLabel && (
          <span
            className="min-w-0 max-w-60 truncate font-mono text-xs text-muted-foreground/80"
            title={tool}
          >
            {toolLabel}
          </span>
        )}
        {!expanded && (
          <span
            className={`min-w-0 truncate text-xs ${
              isError ? "text-red-400/80" : "text-muted-foreground/60"
            }`}
          >
            {collapsedPreview}
          </span>
        )}
      </button>
      {expanded && (
        <pre className="px-4 py-2 text-[11px] text-muted-foreground/80 font-mono whitespace-pre-wrap overflow-x-auto max-h-96 overflow-y-auto bg-background/30">
          {content}
        </pre>
      )}
      <PreviewUrlActions content={content} />
    </div>
  );
});

const WorkingChildEvent = memo(function WorkingChildEvent({ event }: { event: AgentEvent }) {
  const data = event.data;

  if (event.type === "tool_call") {
    const tool = data.tool as string | undefined;
    const input = data.input as Record<string, unknown> | undefined;
    if (!tool) return null;
    return (
      <ToolCallRow
        input={input}
        inputPreview={buildToolInputPreview(input)}
        tool={tool}
      />
    );
  }

  if (event.type === "tool_result") {
    const tool = data.tool as string | undefined;
    const content = normalizeToolResultContent(data.content);
    const isError = data.isError as boolean | undefined;
    if (!content) return null;
    return (
      <ToolResultRow
        content={content}
        isError={isError ?? false}
        isLong={content.length > 200}
        tool={tool}
      />
    );
  }

  if (
    event.type === "assistant_reasoning" ||
    event.type === "assistant.reasoning"
  ) {
    const text = normalizeMarkdownText(data.text ?? data.content);
    if (!text) return null;
    return <ReasoningBlock text={text} />;
  }

  if (event.type === "plan_updated") {
    const explanation = (data.explanation as string | null | undefined) ?? null;
    const plan = ((data.plan as PlanStep[] | undefined) ?? []).filter(Boolean);
    return <PlanUpdatedBlock explanation={explanation} plan={plan} />;
  }

  if (event.type === "policy_decision") {
    const decision = data.decision as string | undefined;
    if (decision === "allow") return null;
    const tool = data.tool as string | undefined;
    return (
      <div className="rounded-lg border border-border bg-card p-3">
        <div className="flex items-center gap-2">
          <Badge variant="secondary" className="shrink-0 text-[10px]">
            <span className="text-purple-400">policy</span>
          </Badge>
          <span className="text-xs text-muted-foreground">
            {tool}: <span className="font-medium text-foreground">{decision}</span>
          </span>
        </div>
      </div>
    );
  }

  return null;
});

const WorkingChildStreamItem = memo(function WorkingChildStreamItem({ item }: { item: StreamItem }) {
  if (item.type === "tool_call") {
    return (
      <ToolCallRow
        input={item.input}
        inputPreview={buildToolInputPreview(item.input)}
        tool={item.name}
      />
    );
  }
  if (item.type === "tool_result") {
    return (
      <ToolResultRow
        content={item.content}
        isError={item.isError}
        isLong={item.content.length > 200}
        tool={item.name}
      />
    );
  }
  if (item.type === "reasoning") {
    return <ReasoningBlock text={item.text} />;
  }
  if (item.type === "plan_updated") {
    return <PlanUpdatedBlock explanation={item.explanation} plan={item.plan} />;
  }
  if (item.type === "plan_delta") {
    return (
      <div className="rounded-lg border border-border bg-card/70 px-4 py-3 text-sm text-muted-foreground">
        {item.delta}
      </div>
    );
  }
  if (item.type === "run_idle") {
    // In-memory liveness ping (issue #386). Rendered as a small
    // "still running" indicator so users see that the agent is
    // alive-but-idle during a long synchronous tool call (e.g.
    // `gh pr checks --watch` waiting on CI) instead of presenting
    // a frozen transcript. The label intentionally does not
    // mention "no output for X seconds" — the watchdog already
    // surfaces that, and the label here is about liveness, not
    // inactivity.
    return <RunIdleIndicator timestamp={item.timestamp} />;
  }
  return null;
});

function RunIdleIndicator({ timestamp }: { timestamp: string }) {
  // Relative time without seconds so the indicator does not
  // visibly tick every cycle. Recomputes on re-render only — the
  // server emits a fresh ping every ~30s so the user gets a
  // periodic refresh. The label is intentionally provider-neutral
  // (issue #386, codex review P2): the same watchdog covers the
  // Anita, Codex, and Claude paths, and hard-coding "Claude" would
  // mislabel sessions on other providers.
  const formatted = useMemo(() => {
    const ms = Date.now() - new Date(timestamp).getTime();
    if (ms < 60 * 1000) return "just now";
    if (ms < 60 * 60 * 1000) return `${Math.round(ms / 60000)} min ago`;
    return new Date(timestamp).toLocaleTimeString();
  }, [timestamp]);
  return (
    <div
      className="flex items-center gap-2 rounded-lg border border-border bg-card/70 px-4 py-2 text-xs text-muted-foreground"
      data-testid="run-idle-indicator"
    >
      <span className="relative flex h-2 w-2">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-60" />
        <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
      </span>
      <span>
        Still running — last activity {formatted}
      </span>
    </div>
  );
}

function PlanUpdatedBlock({
  explanation,
  plan,
}: {
  explanation: string | null;
  plan: PlanStep[];
}) {
  return (
    <div className="rounded-lg border border-border bg-card p-4">
      <div className="flex items-center gap-2">
        <Badge variant="secondary" className="text-[10px]">
          <span className="text-emerald-400">plan</span>
        </Badge>
        <span className="text-xs text-muted-foreground">
          {plan.length} step{plan.length === 1 ? "" : "s"}
        </span>
      </div>
      {explanation ? (
        <p className="mt-3 text-sm text-muted-foreground">{explanation}</p>
      ) : null}
      <div className="mt-3 space-y-2">
        {plan.map((item, index) => (
          <div
            key={`${item.step}-${index}`}
            className="flex items-start gap-3 rounded-md border border-border/70 px-3 py-2"
          >
            <Badge
              variant="secondary"
              className="mt-0.5 shrink-0 text-[10px] uppercase"
            >
              {item.status.replace("_", " ")}
            </Badge>
            <span className="text-sm text-foreground">{item.step}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function UserInputRequestedBlock({
  answers,
  questions,
  onAnswerSelect,
  onDismiss,
  onSubmit,
  submitting = false,
}: {
  answers?: Record<string, string>;
  questions: UserInputQuestion[];
  onAnswerSelect?: (questionId: string, answer: string) => void;
  onDismiss?: () => void;
  onSubmit?: () => void;
  submitting?: boolean;
}) {
  const [activeQuestionIndex, setActiveQuestionIndex] = useState(0);
  const activeQuestion = questions[activeQuestionIndex] ?? questions[0];
  const activeAnswer = activeQuestion ? answers?.[activeQuestion.id] ?? "" : "";
  const optionLabels = activeQuestion?.options.map((option) => option.label) ?? [];
  const customAnswer = activeAnswer && !optionLabels.includes(activeAnswer) ? activeAnswer : "";
  const allAnswered = questions.every((question) => Boolean(answers?.[question.id]?.trim()));
  const activeAnswered = Boolean(activeAnswer.trim());
  const isLastQuestion = activeQuestionIndex >= questions.length - 1;
  const isPlanApproval =
    activeQuestion.id === "claude_exit_plan_mode" ||
    activeQuestion.header.toLowerCase().includes("plan");
  const showCustomAnswer = Boolean(onAnswerSelect || customAnswer);

  useEffect(() => {
    setActiveQuestionIndex((index) => Math.min(index, Math.max(questions.length - 1, 0)));
  }, [questions.length]);

  if (!activeQuestion) return null;

  const handleContinue = () => {
    if (!isLastQuestion) {
      setActiveQuestionIndex((index) => index + 1);
      return;
    }
    onSubmit?.();
  };

  return (
    <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Badge variant="secondary" className="text-[10px]">
            <span className="text-amber-400">waiting</span>
          </Badge>
          <span className="text-sm text-foreground">Agent requested user input</span>
        </div>
        {questions.length > 1 ? (
          <span className="shrink-0 text-xs text-muted-foreground">
            {activeQuestionIndex + 1} / {questions.length}
          </span>
        ) : null}
      </div>
      <div className="mt-3 rounded-md border border-border/70 p-3">
        <div className="text-xs uppercase tracking-wide text-muted-foreground">
          {activeQuestion.header}
        </div>
        <div className="mt-1 text-sm text-foreground">{activeQuestion.question}</div>
        {activeQuestion.options.length > 0 ? (
          <div className="mt-3 space-y-2">
            {activeQuestion.options.map((option) => (
              <button
                key={`${activeQuestion.id}-${option.label}`}
                type="button"
                onClick={() => onAnswerSelect?.(activeQuestion.id, option.label)}
                disabled={!onAnswerSelect || submitting}
                className={`w-full rounded-md px-3 py-2 text-left transition-colors ${
                  activeAnswer === option.label
                    ? "bg-accent text-accent-foreground"
                    : "bg-background/70"
                } ${onAnswerSelect ? "hover:bg-accent/70" : "cursor-default"}`}
              >
                <div className="text-sm text-foreground">{option.label}</div>
                <div className="text-xs text-muted-foreground">{option.description}</div>
              </button>
            ))}
          </div>
        ) : null}
        {showCustomAnswer ? (
          <textarea
            value={customAnswer}
            onChange={(event) => onAnswerSelect?.(activeQuestion.id, event.target.value)}
            disabled={!onAnswerSelect || submitting}
            rows={3}
            placeholder={
              isPlanApproval
                ? "Tell the agent what to do instead..."
                : "Or type your own answer..."
            }
            className="mt-3 min-h-20 w-full resize-y rounded-md border border-border bg-background/80 px-3 py-2 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground focus:border-amber-500/60 disabled:cursor-default disabled:opacity-70"
          />
        ) : null}
      </div>
      {onSubmit || onDismiss ? (
        <div className="mt-4 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            {onDismiss ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={onDismiss}
                disabled={submitting}
              >
                Dismiss
              </Button>
            ) : null}
            {onSubmit ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setActiveQuestionIndex((index) => Math.max(index - 1, 0))}
                disabled={activeQuestionIndex === 0 || submitting}
              >
                Back
              </Button>
            ) : null}
          </div>
          {onSubmit ? (
            <Button
              type="button"
              size="sm"
              onClick={handleContinue}
              disabled={submitting || !activeAnswered || (isLastQuestion && !allAnswered)}
            >
              {submitting ? "Submitting..." : isLastQuestion ? "Continue" : "Next"}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ToolApprovalBlock({
  toolName,
  input,
  onDecision,
  submitting = false,
  supportsAlwaysAllow = true,
}: {
  toolName: string;
  input: Record<string, unknown>;
  onDecision?: (decision: ToolApprovalDecision) => void;
  submitting?: boolean;
  // Whether the agent can persist an "always allow" rule. Anita has no rule
  // set — it answers each gate one-shot — so offering the option would lie
  // about what happens (the next matching tool call still prompts). Hide it
  // there rather than silently downgrading the choice to allow-once.
  supportsAlwaysAllow?: boolean;
}) {
  // ExitPlanMode is an approve-the-plan gate, not a per-tool permission. Its
  // plan text already renders as an assistant message above, so the block only
  // carries the decision buttons.
  const isPlanApproval = toolName === "ExitPlanMode";
  const summary = isPlanApproval ? "" : describeApprovalInput(toolName, input);
  const disabled = !onDecision || submitting;

  return (
    <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-4">
      <div className="flex items-center gap-2">
        <Badge variant="secondary" className="text-[10px]">
          <span className="text-amber-400">approval</span>
        </Badge>
        <span className="text-sm text-foreground">
          {isPlanApproval
            ? "Ready to exit plan mode and implement"
            : `Wants to use ${toolName}`}
        </span>
      </div>
      {summary ? (
        <pre className="mt-3 overflow-x-auto whitespace-pre-wrap rounded-md border border-border/70 bg-background/70 p-3 text-xs text-foreground">
          {summary}
        </pre>
      ) : null}
      <div className="mt-4 flex flex-wrap gap-2">
        {isPlanApproval ? (
          <>
            <Button size="sm" disabled={disabled} onClick={() => onDecision?.("allow_once")}>
              Approve &amp; implement
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={disabled}
              onClick={() => onDecision?.("deny")}
            >
              Keep planning
            </Button>
          </>
        ) : (
          <>
            <Button size="sm" disabled={disabled} onClick={() => onDecision?.("allow_once")}>
              Allow once
            </Button>
            {supportsAlwaysAllow ? (
              <Button
                size="sm"
                variant="secondary"
                disabled={disabled}
                onClick={() => onDecision?.("always_allow")}
              >
                Allow for this session
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              disabled={disabled}
              onClick={() => onDecision?.("deny")}
            >
              Deny
            </Button>
          </>
        )}
      </div>
      {!isPlanApproval && supportsAlwaysAllow ? (
        <p className="mt-2 text-xs text-muted-foreground">
          Allow for this session = same conversation. Won&apos;t ask again for similar commands here. Closed conversations forget it.
        </p>
      ) : null}
    </div>
  );
}

/** Best-effort one-line/-block summary of the action awaiting approval. */
// Implementation lives in client/src/lib/describe-approval-input.ts so it can
// be unit-tested in isolation (see describe-approval-input.test.ts).

function ThreadStatusBlock({
  status,
  activeFlags,
}: {
  status: string;
  activeFlags: string[];
}) {
  return (
    <div className="rounded-lg border border-border bg-card p-3">
      <div className="flex items-center gap-2">
        <Badge variant="secondary" className="text-[10px]">
          <span className="text-cyan-400">thread</span>
        </Badge>
        <span className="text-sm text-foreground">{status}</span>
      </div>
      {activeFlags.length > 0 ? (
        <div className="mt-2 flex flex-wrap gap-2">
          {activeFlags.map((flag) => (
            <Badge key={flag} variant="secondary" className="text-[10px]">
              {flag}
            </Badge>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function ErrorBlock({ text }: { text: unknown }) {
  const normalizedText = normalizeMarkdownText(text);
  return (
    <div className="rounded-lg border border-destructive/50 bg-destructive/10 p-3">
      <div className="flex items-center gap-2">
        <Badge variant="destructive" className="shrink-0 text-[10px]">
          error
        </Badge>
        <span className="text-xs text-destructive-foreground">{normalizedText}</span>
      </div>
    </div>
  );
}

function CancelledBlock({ reason }: { reason: string }) {
  // Soft, non-error indicator for a cooperative run cancellation
  // (Anita SIGINT path, see coding-agent#66). Mirrors the muted
  // styling of a `run.completed` indicator so the user sees a single
  // clean "Run cancelled" line and *not* a red error banner.
  const label = `Run cancelled${reason ? ` · ${reason}` : ""}`;
  return (
    <div className="flex items-center gap-2 py-1">
      <div className="h-px flex-1 bg-border" />
      <span className="text-xs text-muted-foreground">{label}</span>
      <div className="h-px flex-1 bg-border" />
    </div>
  );
}

function SourceViewerPanel({
  projectId,
  preview,
  worktreeId,
  onOpenFile,
  onPreviewSaved,
  onDirtyChange,
  onDraftEdit,
  onBackToExplorer,
}: {
  projectId: string;
  preview: SourceFilePreview | null;
  worktreeId?: string;
  onOpenFile: (path: string) => void;
  onPreviewSaved?: (saved: { path: string; relativePath: string; content: string; savedAt: string }) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onDraftEdit?: () => void;
  onBackToExplorer: () => boolean;
}) {
  const selectedLine = preview?.line;
  const [editedPreview, setEditedPreview] = useState<SourceFilePreview | null>(null);
  const [mobileView, setMobileView] = useState<"explorer" | "editor">(
    preview ? "editor" : "explorer"
  );
  const [editorVersion, setEditorVersion] = useState(0);

  // The CodeMirror buffer is the source of truth for the on-screen
  // content. We swap `preview` for `editedPreview` after a successful
  // save so the dirty flag clears and the new mtime is reflected in
  // any UI that reads from it (the file-tree selection, the tab
  // label, etc.). We keep `preview` for everything else so the
  // upstream "open this file" path stays a single source of truth.
  const displayedPreview = editedPreview ?? preview;

  useEffect(() => {
    setEditedPreview(null);
  }, [preview?.file.path, preview?.file.content]);

  // A tree selection, file finder result, or source reference all update
  // preview through the same parent path. Keep the tree mounted while it is
  // hidden so its expanded folders and scroll position survive the return.
  useEffect(() => {
    if (preview) setMobileView("editor");
  }, [preview]);

  const returnToExplorer = () => {
    if (!onBackToExplorer()) return;
    // A confirmed back action discards the draft. Remounting the editor
    // resets CodeMirror before the file is opened again.
    setEditorVersion((version) => version + 1);
    setMobileView("explorer");
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex min-h-0 flex-1">
        <div className={`${mobileView === "explorer" ? "flex-1" : "hidden"} min-w-0 overflow-y-auto bg-muted/10 py-2 md:block md:w-56 md:flex-none md:border-r md:border-border`}>
          <FileTree
            activePath={displayedPreview?.file.path}
            onOpenFile={onOpenFile}
            projectId={projectId}
            worktreeId={worktreeId}
          />
        </div>
        <div className={`${mobileView === "editor" ? "flex" : "hidden"} min-w-0 flex-1 flex-col md:flex`}>
          <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-3">
            <button
              type="button"
              onClick={returnToExplorer}
              className="-ml-2 flex h-10 shrink-0 items-center gap-1 rounded px-2 text-xs text-muted-foreground hover:bg-muted/40 hover:text-foreground md:hidden"
              aria-label="Back to file explorer"
              title="Back to file explorer"
            >
              <ArrowLeft className="h-4 w-4" />
              <span>Files</span>
            </button>
            <FileCode className="h-4 w-4 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
              {displayedPreview ? (
                <>
                  {displayedPreview.file.relativePath}
                  {selectedLine ? <span className="text-muted-foreground">:{selectedLine}</span> : null}
                </>
              ) : (
                <span className="font-sans text-muted-foreground">Select a file</span>
              )}
            </div>
          </div>
          {displayedPreview?.file.image ? (
            <SourceImagePreview key={displayedPreview.file.path} projectId={projectId} worktreeId={worktreeId} path={displayedPreview.file.path} />
          ) : displayedPreview ? (
            <SourceEditor
              key={`${displayedPreview.file.path}:${editorVersion}`}
              file={displayedPreview.file}
              projectId={projectId}
              worktreeId={worktreeId}
              onOpenFile={onOpenFile}
              initialLine={selectedLine}
              lineNavigationId={preview?.navigationId}
              onDirtyChange={onDirtyChange}
              onDraftEdit={onDraftEdit}
              onSaved={(saved) => {
                // Refresh the parent cache so the file-tree active
                // marker and the Files tab title both reflect the
                // saved content + mtime. We construct a new
                // SourceFilePreview rather than mutating the existing
                // one because React's referential identity is what
                // the source-of-truth `useEffect` above keys off.
                setEditedPreview({
                  file: {
                    path: saved.path,
                    relativePath: saved.relativePath,
                    content: saved.content,
                  },
                  line: selectedLine,
                });
                onPreviewSaved?.(saved);
              }}
            />
          ) : (
            <div className="flex flex-1 items-center justify-center px-4 text-center text-sm text-muted-foreground">
              Choose a file from the tree.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

const FileTree = memo(function FileTree({
  activePath,
  onOpenFile,
  projectId,
  worktreeId,
}: {
  activePath?: string;
  onOpenFile: (path: string) => void;
  projectId: string;
  worktreeId?: string;
}) {
  const [entriesByPath, setEntriesByPath] = useState<Record<string, SourceDirectoryEntry[]>>({});
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => new Set([""]));
  const [loadingPaths, setLoadingPaths] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const entriesByPathRef = useRef(entriesByPath);
  const loadingPathsRef = useRef(loadingPaths);

  useEffect(() => {
    entriesByPathRef.current = entriesByPath;
  }, [entriesByPath]);

  useEffect(() => {
    loadingPathsRef.current = loadingPaths;
  }, [loadingPaths]);

  const loadDirectory = (dirPath: string) => {
    if (entriesByPathRef.current[dirPath] || loadingPathsRef.current.has(dirPath)) return;
    setError(null);
    setLoadingPaths((current) => new Set(current).add(dirPath));
    fetchSourceDirectory(projectId, dirPath || undefined, worktreeId)
      .then((entries) => {
        setEntriesByPath((current) => ({ ...current, [dirPath]: entries }));
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : "Failed to list files");
      })
      .finally(() => {
        setLoadingPaths((current) => {
          const next = new Set(current);
          next.delete(dirPath);
          return next;
        });
      });
  };

  // Re-fetch every directory the user currently has expanded while keeping
  // their navigation state intact. Issue #177.
  const refresh = useCallback(() => {
    setError(null);
    setEntriesByPath({});
    setLoadingPaths(new Set());
    entriesByPathRef.current = {};
    loadingPathsRef.current = new Set();
    setExpandedPaths((current) => {
      current.forEach((path) => loadDirectory(path));
      return current;
    });
  }, []);

  useEffect(() => {
    entriesByPathRef.current = {};
    loadingPathsRef.current = new Set();
    setEntriesByPath({});
    setExpandedPaths(new Set([""]));
    setLoadingPaths(new Set());
    setError(null);
  }, [projectId, worktreeId]);

  useEffect(() => {
    loadDirectory("");
  }, [projectId, worktreeId]);

  const toggleDirectory = (entry: SourceDirectoryEntry) => {
    const dirPath = entry.path;
    setExpandedPaths((current) => {
      const next = new Set(current);
      if (next.has(dirPath)) {
        next.delete(dirPath);
      } else {
        next.add(dirPath);
        loadDirectory(dirPath);
      }
      return next;
    });
  };

  const renderEntries = (dirPath: string, depth: number): React.ReactNode => {
    const entries = entriesByPath[dirPath] ?? [];
    if (loadingPaths.has(dirPath) && entries.length === 0) {
      return (
        <div className="px-3 py-1.5 text-xs text-muted-foreground">
          Loading...
        </div>
      );
    }

    return entries.map((entry) => {
      const isDirectory = entry.type === "directory";
      const expanded = isDirectory && expandedPaths.has(entry.path);
      const active = !isDirectory && activePath === entry.path;
      return (
        <div key={entry.path}>
          <button
            type="button"
            onClick={() => {
              if (isDirectory) {
                toggleDirectory(entry);
              } else {
                onOpenFile(entry.path);
              }
            }}
            className={`flex h-7 w-full min-w-0 items-center gap-1.5 px-2 pr-3 text-left text-xs transition-colors ${
              active
                ? "bg-accent/40 text-foreground"
                : "text-muted-foreground hover:bg-muted/40 hover:text-foreground"
            }`}
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            title={entry.relativePath}
          >
            {isDirectory ? (
              expanded ? (
                <FolderOpen className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <Folder className="h-3.5 w-3.5 shrink-0" />
              )
            ) : (
              <FileText className="h-3.5 w-3.5 shrink-0" />
            )}
            <span className="min-w-0 truncate">{entry.name}</span>
          </button>
          {expanded ? renderEntries(entry.path, depth + 1) : null}
        </div>
      );
    });
  };

  const isLoading = loadingPaths.size > 0;

  return (
    <div>
      <div className="flex items-center justify-between px-3 pb-2">
        <div className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground/70">
          Explorer
        </div>
        <button
          type="button"
          onClick={refresh}
          disabled={isLoading}
          className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground/70 transition-colors hover:bg-accent/20 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
          title="Refresh file tree"
          aria-label="Refresh file tree"
        >
          <RefreshCw className={`h-3 w-3 ${isLoading ? "animate-spin" : ""}`} />
        </button>
      </div>
      {error ? (
        <div className="mx-2 mb-2 rounded border border-destructive/30 bg-destructive/10 px-2 py-1.5 text-xs text-destructive">
          {error}
        </div>
      ) : null}
      {renderEntries("", 0)}
    </div>
  );
});

/*
 * Preview chrome (URL bar, status, empty state). The live `<webview>` itself is
 * owned by the app-level `PreviewBrowserProvider` and overlaid onto the
 * `placeholderRef` element so it survives session/worktree switches (issue #158).
 */
function PreviewPanel({
  projectRoot,
  state,
  onClear,
  onOpenUrl,
  onReload,
  onSetInput,
  onSelectTab,
  onCloseTab,
  placeholderRef,
}: {
  projectRoot?: string;
  state: PreviewPaneState;
  onClear: () => void;
  onOpenUrl: (url: string) => void;
  onReload: () => void;
  onSetInput: (input: string) => void;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  // Region the pool sizes/positions the live webview over.
  placeholderRef: (element: HTMLDivElement | null) => void;
}) {
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    onOpenUrl(state.input);
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {state.tabs.length > 1 && (
        <div className="flex h-8 shrink-0 items-center gap-1 overflow-x-auto border-b border-border bg-[#1c1c1e] px-2">
          {state.tabs.map((tab, index) => (
            <div key={tab.id} className={`flex max-w-48 shrink-0 items-center rounded text-xs ${tab.id === state.activeTabId ? "bg-accent/30 text-foreground" : "text-muted-foreground"}`}>
              <button type="button" onClick={() => onSelectTab(tab.id)}
                className="min-w-0 flex-1 truncate px-2 py-1 text-left"
                title={tab.title ?? tab.url ?? `Tab ${index + 1}`}
                aria-label={`Switch to ${tab.title ?? tab.url ?? `Tab ${index + 1}`}`}>
                {tab.title ?? tab.url ?? `Tab ${index + 1}`}
              </button>
              <button type="button" onClick={() => onCloseTab(tab.id)}
                className="px-1.5 py-1 hover:text-foreground" title="Close tab"
                aria-label={`Close tab ${index + 1}`}><X className="h-3 w-3" /></button>
            </div>
          ))}
        </div>
      )}
      <form
        onSubmit={submit}
        className="flex h-10 shrink-0 items-center gap-2 border-b border-border bg-[#1c1c1e] px-2"
      >
        <Globe2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <input
          value={state.input}
          onChange={(event) => onSetInput(event.target.value)}
          placeholder="https://example.com, localhost:5173, or project file path"
          className="h-7 min-w-0 flex-1 rounded border border-border bg-background px-2 text-xs text-foreground outline-none placeholder:text-muted-foreground focus:border-ring"
        />
        <button
          type="submit"
          className="h-7 shrink-0 rounded border border-border bg-background px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          Open
        </button>
        <button
          type="button"
          onClick={onReload}
          disabled={!state.url}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent/20 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
          title="Reload preview"
          aria-label="Reload preview"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${state.loading ? "animate-spin" : ""}`} />
        </button>
        <button
          type="button"
          onClick={onClear}
          disabled={!state.url}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent/20 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
          title="Close preview"
          aria-label="Close preview"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </form>
      {state.error ? (
        <div className="border-b border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {state.error}
        </div>
      ) : null}
      {state.title || state.url ? (
        <div className="flex h-7 shrink-0 items-center gap-2 border-b border-border px-3 text-[11px] text-muted-foreground">
          <span className="min-w-0 truncate">{state.title ?? state.url}</span>
          {projectRoot ? (
            <span className="hidden shrink-0 text-muted-foreground/50 lg:inline">
              Web URLs and project files
            </span>
          ) : null}
        </div>
      ) : null}
      <div ref={placeholderRef} className="relative min-h-0 flex-1">
        {!state.url && (
          <div className="flex h-full items-center justify-center px-6 text-center">
            <div className="max-w-sm">
              <Globe2 className="mx-auto mb-3 h-7 w-7 text-muted-foreground/60" />
              <div className="text-sm font-medium text-foreground">No preview open</div>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                Open a web URL or an HTML/file path inside the active project.
              </p>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

interface ImagePreviewItem {
  src: string;
  name: string;
  mimeType: string;
}

/*
 * Full-size image viewer used by the message-feed `AttachmentStrip`
 * and the composer thumbnail. Built on the shared `Dialog` primitive
 * so Escape, the backdrop click, and the close button all dismiss the
 * viewer for free. The popup is sized to a 90vw x 90vh surface on
 * desktop and falls back to the dialog's mobile padding so it looks
 * good on a narrow viewport (#360).
 */
function ImagePreviewDialog({
  open,
  item,
  onOpenChange,
}: {
  open: boolean;
  item: ImagePreviewItem | null;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-w-[90vw] max-h-[90vh] w-auto sm:max-w-[90vw] p-3 sm:p-4"
        aria-describedby={undefined}
      >
        <DialogHeader className="gap-1">
          <DialogTitle className="break-all">
            {item?.name ?? "Image preview"}
          </DialogTitle>
          {item?.mimeType ? (
            <p className="font-mono text-[10px] text-muted-foreground">
              {item.mimeType}
            </p>
          ) : null}
        </DialogHeader>
        {item ? (
          <img
            src={item.src}
            alt={item.name}
            className="block max-w-[90vw] max-h-[80vh] object-contain mx-auto select-none"
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function AttachmentStrip({ attachments }: { attachments?: SessionAttachment[] }) {
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  if (!attachments || attachments.length === 0) return null;
  const previewable = attachments.filter(
    (attachment) =>
      attachment.isImage &&
      typeof attachment.url === "string" &&
      PREVIEWABLE_IMAGE_TYPES.has(attachment.mimeType ?? ""),
  );
  const previewItem =
    previewIndex !== null && previewIndex < previewable.length
      ? previewable[previewIndex]
      : null;
  return (
    <>
      <div className="mb-2 flex flex-wrap justify-end gap-2">
        {attachments.map((attachment, index) => {
          const id = normalizeMarkdownText(attachment.id) || `attachment-${index}`;
          const name = normalizeMarkdownText(attachment.name) || "attachment";
          const mimeType = normalizeMarkdownText(attachment.mimeType);
          const path = normalizeMarkdownText(attachment.path);
          const url = normalizeMarkdownText(attachment.url);
          const size = typeof attachment.size === "number" ? attachment.size : Number.NaN;
          const canPreview =
            attachment.isImage &&
            url !== "" &&
            PREVIEWABLE_IMAGE_TYPES.has(mimeType);
          // Map this attachment's index back into the previewable list so a
          // non-image attachment between two image attachments opens the
          // correct one. Falling back to -1 (not previewable) leaves the
          // thumbnail as a non-interactive icon.
          const previewableIndex = canPreview
            ? previewable.findIndex(
                (entry) => normalizeMarkdownText(entry.url) === url,
              )
            : -1;
          return (
          <div
            key={id}
            className="flex max-w-56 items-center gap-2 rounded-md border border-border/70 bg-background/70 px-2 py-1.5 text-xs"
            title={path}
          >
            {canPreview ? (
              <button
                type="button"
                onClick={() => previewableIndex >= 0 && setPreviewIndex(previewableIndex)}
                aria-label={`Preview ${name}`}
                title="Preview image"
                className="flex h-8 w-8 shrink-0 cursor-zoom-in items-center justify-center overflow-hidden rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <img
                  src={url}
                  alt=""
                  className="h-full w-full object-cover"
                />
              </button>
            ) : (
              <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
            )}
            <div className="min-w-0">
              <div className="truncate text-foreground">{name}</div>
              {Number.isFinite(size) ? (
                <div className="text-[10px] text-muted-foreground">
                  {formatBytes(size)}
                </div>
              ) : null}
            </div>
          </div>
          );
        })}
      </div>
      <ImagePreviewDialog
        open={previewItem !== null}
        item={
          previewItem
            ? {
                src: normalizeMarkdownText(previewItem.url),
                name: normalizeMarkdownText(previewItem.name) || "attachment",
                mimeType: normalizeMarkdownText(previewItem.mimeType),
              }
            : null
        }
        onOpenChange={(open) => {
          if (!open) setPreviewIndex(null);
        }}
      />
    </>
  );
}

function ChangesPanel({
  localFiles,
  branchFiles,
  projectRoot,
}: {
  localFiles: DiffFile[];
  branchFiles: DiffFile[];
  projectRoot?: string;
}) {
  const hasBranch = branchFiles.length > 0;
  const [tab, setTab] = useState<"local" | "branch">("local");
  const activeFiles = tab === "branch" && hasBranch ? branchFiles : localFiles;
  const { added: localAdded, deleted: localDeleted } = summarizeDiffFiles(localFiles);
  const { added: branchAdded, deleted: branchDeleted } = summarizeDiffFiles(branchFiles);
  const hasLocal = localFiles.length > 0;

  return (
    <ProjectRootContext.Provider value={projectRoot}>
      <div className="flex flex-col h-full">
        {hasBranch && (
          <div className="flex shrink-0 items-center gap-1 px-2 pt-2 pb-1">
            <button
              onClick={() => hasLocal && setTab("local")}
              disabled={!hasLocal}
              className={`flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                !hasLocal
                  ? "text-muted-foreground/40 cursor-not-allowed"
                  : tab === "local"
                  ? "bg-accent/40 text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Local
              <span className="font-mono text-[10px] text-muted-foreground/40">
                <span className={hasLocal ? "text-green-400/90" : ""}>+{localAdded}</span>{" "}
                <span className={hasLocal ? "text-red-400/90" : ""}>-{localDeleted}</span>
              </span>
            </button>
            <button
              onClick={() => setTab("branch")}
              className={`flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                tab === "branch" ? "bg-accent/40 text-foreground" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Branch
              <span className="font-mono text-[10px] text-muted-foreground/70">
                <span className="text-green-400/90">+{branchAdded}</span>{" "}
                <span className="text-red-400/90">-{branchDeleted}</span>
              </span>
            </button>
          </div>
        )}
        <div className="flex-1 overflow-y-auto py-2 px-3 space-y-2">
          {activeFiles.length === 0 ? (
            <p className="px-1 pt-1 text-xs text-muted-foreground/50">No changes</p>
          ) : activeFiles.map((file) => (
            <DiffBlock key={file.path} files={[file]} />
          ))}
        </div>
      </div>
    </ProjectRootContext.Provider>
  );
}

export function SessionView({
  projectId,
  sessionId,
  worktreeId,
  project,
  projectTaskQueue,
  onCoordinatorChanged,
  mobileSidebarOpen = false,
  mobileSidebarTriggerRef,
  onMobileSidebarClose,
  onMobileHeadingChange,
  onSessionCreated,
  onBackgroundComplete,
  onOpenConversation,
  prPanelRequestId,
  onPrPanelRequestHandled,
  shortcutBindings = null,
  autoAdvance = true,
  onToggleAutoAdvance,
  onFocusDone,
  onFocusSkip,
  task = null,
  onTaskChange,
  onReopenTask,
  onNewTaskSession,
  onTitleChange,
  onFocusAdvanceAfterSend,
  focusAdvanceCountdown = null,
  onArchive,
  onDiffSummary,
  onSourceEditorDirtyChange,
  onSourceEditorDraftEdit,
}: SessionViewProps) {
  // Composer draft persistence (issue #251): rehydrate the textarea and skill
  // chips from localStorage so an in-progress message survives re-mounts and
  // reloads. Keyed per-session (or per project+worktree for the new-session
  // view).
  const composerDraftKey = buildComposerDraftKey(sessionId, projectId, worktreeId);
  const initialComposerDraft = useMemo(
    () => loadComposerDraft(composerDraftKey),
    // Only the first mount's key matters here; key changes are handled by the
    // view reset below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );
  const [message, setMessage] = useState(initialComposerDraft.text);
  const [composerHasFocus, setComposerHasFocus] = useState(false);
  const [isMobileComposerViewport, setIsMobileComposerViewport] = useState(
    () =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia(MOBILE_COMPOSER_MEDIA_QUERY).matches,
  );
  // Desktop viewport drives the right-panel split layout (chat +
  // side panel with the resize handle between them). It's the exact
  // inverse of `isMobileComposerViewport` — both listen to the same
  // `(max-width: 767px)` media query via the effect below — but we
  // keep the value distinct so the right-panel logic never reads
  // `mobilePanel === "agent"` as a proxy for "we're on desktop".
  // `mobilePanel` is a mobile-only concept (it picks the full-screen
  // panel on phones); desktop uses `terminalOpen` and `rightTab` to
  // drive its side panel. Conflating the two was the source of the
  // desktop regressions where opening a file in the Files tab, or
  // surfacing the Preview tab from an agent URL, silently flipped
  // `mobilePanel` to a non-"agent" value, which in turn hid the
  // resize handle and made the toggle button a no-op because the
  // right panel stayed mounted via the `mobilePanel === "files"`
  // branch.
  const isDesktopViewport = !isMobileComposerViewport;
  // `isDesktopViewport` is read inside the `openSourcePath`
  // `.then()` callback, which runs after an async file fetch. The
  // viewport can change between the request start and the
  // resolution (the user rotated the device, or resized a
  // responsive window mid-load), so the captured React state
  // would be stale. The ref is kept in sync with the state via
  // the effect below; reading `.current` inside the promise
  // always returns the viewport value at resolve time.
  const isDesktopViewportRef = useRef(isDesktopViewport);
  useEffect(() => {
    isDesktopViewportRef.current = isDesktopViewport;
  }, [isDesktopViewport]);
  const composerLayout = getComposerLayout(
    isMobileComposerViewport,
    composerHasFocus,
    COMPOSER_MAX_LINES,
  );
  const [pendingMessage, setPendingMessage] = useState<string | null>(null);
  const pendingMessageRef = useRef(pendingMessage);
  pendingMessageRef.current = pendingMessage;
  const pendingMessageAfterEventIdRef = useRef<string | null>(null);
  const pendingSentMessageRef = useRef("");
  const streamGenerationRef = useRef(0);
  const coordinatorPrompts = useMemo(() => new CoordinatorPrompts(), [projectId, worktreeId, sessionId]);
  const stoppedPromptRef = useRef<StoppedPrompt | null>(null);
  const [pendingAttachments, setPendingAttachments] = useState<SessionAttachment[]>([]);
  const [composerAttachments, setComposerAttachments] = useState<ComposerAttachment[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  // Index of the composer attachment currently shown in the full-size image
  // preview. `null` keeps the dialog closed (#360). Each attachment is keyed
  // by `attachment.id`, which is also used to look the attachment up when the
  // dialog opens.
  const [composerPreviewId, setComposerPreviewId] = useState<string | null>(null);
  const [streaming, setStreaming] = useState(false);
  // True while this component has its own live SSE for the viewed session.
  // Distinct from `streaming`, which stays true across server-driven queue
  // draining (when there's no own SSE). The event poller keys off this so it
  // engages once our SSE closes but the run continues server-side (#113).
  const [ownStreamActive, setOwnStreamActive] = useState(false);
  // Codex ends native steering at its terminal event, before the enclosing
  // SSE emits `done`. Keep that narrower lifecycle separate from `streaming`.
  const nativeSteerStateRef = useRef<NativeSteerState>("unknown");
  useEffect(() => {
    nativeSteerStateRef.current = "unknown";
  }, [sessionId]);
  // Messages enqueued while a run is streaming (replayed one-at-a-time on
  // clean completion). The server is the source of truth; this mirrors it
  // for rendering. See issue #113.
  const [queue, setQueue] = useState<QueuedMessage[]>([]);
  // Stable view of `queue` for use inside stream-event closures.
  const queueRef = useRef<QueuedMessage[]>([]);
  // True while a Claude/Anita "steer" is stopping the current run and
  // resuming with the steer text. The composer is disabled during this
  // transition so a second steer can't race the stop+resume.
  const [steerInProgress, setSteerInProgress] = useState(false);
  const steerInProgressRef = useRef(false);
  // Carries the steer text across the stop -> stream-close -> resume hop
  // for emulated (Claude/Anita) steering, together with the mention and
  // selection chips snapshotted when the user pressed steer. The resume
  // runs in a completion handler that closed over the chip state from
  // when the original run started, so reading `activeMentions` /
  // `activeSelections` there would replay stale chips (issue #416).
  const pendingSteerRef = useRef<{
    text: string;
    mentions: FileMention[];
    selections: SelectionMention[];
  } & BackgroundEmulatedSteer | null>(null);
  const [queuedStreamStart, setQueuedStreamStart] = useState<QueuedStreamStart | null>(null);
  const [streamItems, setStreamItems] = useState<StreamItem[]>([]);
  const [sessionTranscript, setSessionTranscript] = useState<SessionTranscript>({
    sessionId: null,
    events: [],
  });
  const events = visibleSessionEvents(sessionTranscript, sessionId);
  const eventsRef = useRef(events);
  eventsRef.current = events;
  // A request can finish after navigation. Read the current render's target
  // when it commits, rather than the session id captured when it started.
  const transcriptTargetRef = useRef({ projectId, worktreeId, sessionId });
  transcriptTargetRef.current = { projectId, worktreeId, sessionId };
  const commitEvents = (
    targetSessionId: string,
    update: AgentEvent[] | ((current: AgentEvent[]) => AgentEvent[]),
  ) => {
    setSessionTranscript((previous) =>
      updateSessionTranscript(
        previous,
        transcriptTargetRef.current.projectId === projectId &&
          transcriptTargetRef.current.worktreeId === worktreeId
          ? transcriptTargetRef.current.sessionId
          : undefined,
        targetSessionId,
        update,
      )
    );
  };
  // True while the initial event fetch for the current `sessionId` is in
  // flight. Surfaces a centered spinner in the transcript so the user gets
  // feedback that the conversation is loading. The first page is
  // tail-paginated (issue #404) so a 1000-turn conversation paints
  // within ~250ms regardless of transcript size; subsequent
  // scroll-to-top loads use the `loadingEarlier` flag instead of this
  // one. Cleared once the first page resolves; refetches during
  // streaming / dismiss / approval do not re-trigger this.
  const [initialEventsLoading, setInitialEventsLoading] = useState(false);
  // True while a "load earlier" page request (issue #404) is in
  // flight — i.e. the user has scrolled to the top of the timeline
  // and we're fetching the next-older page to prepend. Renders an
  // inline indicator at the top of the transcript instead of the
  // centered spinner, so the user's reading position stays visible.
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  // `true` once the user has scrolled past the oldest event currently
  // loaded. When the transcript is paginated, a long conversation
  // only has the LAST page in memory; once the user has scrolled
  // back to the top, we set this to `true` and never set it back so
  // the page-load trigger doesn't re-fire on every nudge of the
  // scrollbar. Reset by the session-switch effect above.
  const [reachedTranscriptStart, setReachedTranscriptStart] = useState(false);
  // Page size for the initial tail-paginated read. 100 is enough
  // for a screenful of turns and keeps the dedupe cost trivial; a
  // scrolled-up fetch uses the same value so adjacent pages are
  // stitchable without re-tuning.
  const PAGE_SIZE = 100;
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const isCoordinator = Boolean(sessionId && project?.coordinatorSessionId === sessionId);
  const coordinatorMessageId = isCoordinator ? project?.coordinatorLatestMessageId : undefined;
  const coordinatorMessageRendered = !!coordinatorMessageId && events.some((event) => event.id === coordinatorMessageId);
  useEffect(() => {
    if (!sessionId || !coordinatorMessageId || streaming || coordinatorMessageRendered) return;
    let cancelled = false;
    fetchEventsPage(projectId, sessionId, { worktreeId, limit: PAGE_SIZE }).then((next) => {
      if (!cancelled) commitEvents(sessionId, (current) => {
        const ids = new Set(current.map((event) => event.id));
        return [...current, ...next.filter((event) => !ids.has(event.id))];
      });
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [coordinatorMessageId, coordinatorMessageRendered, projectId, sessionId, streaming, worktreeId]);
  useEffect(() => {
    if (!sessionId || !coordinatorMessageId || !coordinatorMessageRendered || !project?.coordinatorUnread) return;
    const markIfVisible = () => {
      if (document.visibilityState === "visible") {
        void markCoordinatorSeen(projectId, sessionId, coordinatorMessageId).catch(() => {});
      }
    };
    markIfVisible();
    document.addEventListener("visibilitychange", markIfVisible);
    return () => document.removeEventListener("visibilitychange", markIfVisible);
  }, [coordinatorMessageId, coordinatorMessageRendered, project?.coordinatorUnread, projectId, sessionId]);
  const coordinatorViewMounted = useRef(true);
  useEffect(() => { coordinatorViewMounted.current = true; return () => { coordinatorViewMounted.current = false; }; }, []);
  const coordinatorSwitch = useCoordinatorSwitch(async (selection) => {
    if (!sessionId) throw new Error("No coordinator selected");
    const replacement = await switchCoordinator(projectId, sessionId, selection.provider, selection.model);
    onCoordinatorChanged?.();
    if (coordinatorViewMounted.current && transcriptTargetRef.current.sessionId === sessionId) onOpenConversation?.(replacement);
  });
  const requestCoordinatorSwitch = (provider: string, model: string) => {
    coordinatorSwitch.request({ provider: selectedProvider, model: selectedModel }, { provider, model });
  };
  const [preferredModel, setPreferredModel] = useState<string>(
    sessionId ? "" : initialComposerDraft.model ?? ""
  );
  const [selectedReasoningEffort, setSelectedReasoningEffort] =
    useState<ReasoningEffort>(initialComposerDraft.reasoningEffort ?? "medium");
  const [selectedServiceTier, setSelectedServiceTier] =
    useState<ServiceTier>(initialComposerDraft.serviceTier ?? "flex");
  const selectedMode = "default";
  const [sessionTitle, setSessionTitle] = useState<string | undefined>();
  // True while this session has no user turn yet (the UI's
  // empty-message branch shortcut creates it that way — issue #364
  // + #381 P2). Drives the composer pickers' lock: while unstarted,
  // the provider/model/mode pickers stay unlocked so the user can
  // swap the agent on the first turn; the moment the user types a
  // turn and the server resumes the session, the flag is cleared
  // and the pickers lock back to the session's chosen provider.
  const [unstarted, setUnstarted] = useState(false);
  const [titleDialogOpen, setTitleDialogOpen] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [savingTitle, setSavingTitle] = useState(false);
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [showReasoningEffortPicker, setShowReasoningEffortPicker] = useState(false);
  const [activeStreamSessionId, setActiveStreamSessionId] = useState<string | null>(sessionId ?? null);
  // Issue #384: cache the current session's parent + children so
  // the floating focus panel can render its `Parent` / `Children`
  // rows. The hook fires on session id change and on the global
  // refresh counter (bumped by App.tsx when the project event
  // stream fires) so a child spawned or finished in another tab
  // shows up here without polling. The hook returns `null` until
  // the first fetch resolves, which is the correct default for a
  // session with no parent and no children (no rows to render).
  // We key off `activeStreamSessionId ?? sessionId` so the rows
  // stay correct while a brand-new session is attaching from a
  // `startSession` call: the `activeStreamSessionId` flips the
  // moment the SSE reports `run.started`, before the user
  // navigates.
  const relationshipsSessionId = activeStreamSessionId ?? sessionId ?? null;
  const relationships = useSessionRelationships(relationshipsSessionId);
  const [agentProviders, setAgentProviders] = useState<AgentProviderInfo[]>([]);
  const [agents, setAgents] = useState<import("../api.ts").AgentStatus[]>([]);
  const [providersLoaded, setProvidersLoaded] = useState(false);
  const [providerLoadError, setProviderLoadError] = useState<string | null>(null);
  const [preferredProvider, setPreferredProvider] = useState<string>(
    initialComposerDraft.provider ?? "anita"
  );
  const [providerResolved, setProviderResolved] = useState(!sessionId);
  const [showProviderPicker, setShowProviderPicker] = useState(false);
  const initialTerminalState = loadStoredTerminals(projectId, worktreeId);
  const [terminalTabs, setTerminalTabs] = useState<TerminalTab[]>(initialTerminalState.tabs);
  const [activeTerminalId, setActiveTerminalId] = useState<string>(initialTerminalState.activeId);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const rightPanelResize = useResizablePanel({
    storageKey: "rightPanelWidth",
    defaultWidth: Math.round(window.innerWidth / 2),
    minWidth: 280,
    maxWidth: Math.round(window.innerWidth * 0.75),
    invert: true,
  });
  const [runScriptPending, setRunScriptPending] = useState(false);
  const [mobilePanel, setMobilePanel] = useState<MobilePanel>("agent");
  const [rightTab, setRightTab] = useState<RightPanelTab>("terminal");
  // Tracks the file path(s) the user has opened in the Files panel,
  // most recent first. Used to rank recently-opened files at the top
  // of the fuzzy file finder before the user types anything (issue
  // #313). Capped so the list doesn't grow unbounded.
  const [recentFilePaths, setRecentFilePaths] = useState<string[]>([]);
  const [fileFinderOpen, setFileFinderOpen] = useState(false);
  const MAX_RECENT_FILES = 8;
  const [gitDiffFiles, setGitDiffFiles] = useState<DiffFile[]>([]);
  const [gitDiffLoaded, setGitDiffLoaded] = useState(false);
  const [branchDiffFiles, setBranchDiffFiles] = useState<DiffFile[]>([]);
  // Open PR for the worktree's current branch (issue #387). `null`
  // means "no PR" — the tab hides itself in that case. `undefined`
  // means we haven't loaded yet, so the tab is also hidden to avoid
  // flashing its button before the first fetch resolves.
  const [pullRequest, setPullRequest] = useState<PullRequest | null | undefined>(undefined);
  // Mirror the diff totals to the parent so it can render the same
  // `+X -Y` chip in surfaces SessionView doesn't own (the mobile top
  // header in App.tsx). Null when there's no session or no changes.
  const diffSummary = useMemo(
    () => {
      if (!sessionId) return null;
      const { added, deleted } = summarizeDiffFiles(
        gitDiffFiles.length > 0 ? gitDiffFiles : branchDiffFiles,
      );
      if (added === 0 && deleted === 0) return null;
      return { added, deleted };
    },
    [sessionId, gitDiffFiles, branchDiffFiles],
  );
  useEffect(() => {
    onDiffSummary?.(diffSummary);
  }, [diffSummary, onDiffSummary]);
  const [userInputDraft, setUserInputDraft] = useState<Record<string, string>>({});
  const [submittingUserInput, setSubmittingUserInput] = useState(false);
  const [submittingApprovalId, setSubmittingApprovalId] = useState<string | null>(null);
  const [activeWorktree, setActiveWorktree] = useState<Worktree | null>(null);
  useEffect(() => {
    onMobileHeadingChange?.({
      sessionId: sessionId ?? "",
      title: sessionId ? sessionTitle || "Untitled conversation" : project?.name ?? "Project",
      context: `${project?.name ?? "Project"}${activeWorktree?.name ? ` / ${activeWorktree.name}` : ""}`,
    });
  }, [sessionId, sessionTitle, project?.name, activeWorktree?.name, onMobileHeadingChange]);
  const [continuingOnMain, setContinuingOnMain] = useState(false);
  const [sourcePreview, setSourcePreview] = useState<SourceFilePreview | null>(null);
  const sourceNavigationIdRef = useRef(0);
  // True while the SourceEditor (Files tab) has unsaved edits.
  // Drives the browser, Files tab, and app navigation guards.
  const [sourceEditorDirty, setSourceEditorDirty] = useState(false);
  // Browser-level guard: when the SourceEditor is dirty, warn on
  // tab close / window unload. The handler is registered only
  // while dirty so it doesn't intercept every navigation; modern
  // browsers ignore the prompt text and show their own "Leave
  // site?" chrome, but the `returnValue` assignment is what
  // triggers it.
  useEffect(() => {
    if (!sourceEditorDirty) return;
    function handleBeforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = "";
      return "";
    }
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [sourceEditorDirty]);
  // Element the app-level preview pool overlays the live `<webview>` onto. Set
  // by `PreviewPanel` only while the Preview tab is visible (issue #158).
  const [previewPlaceholder, setPreviewPlaceholder] = useState<HTMLDivElement | null>(null);
  // Slash-command skills. The list is fetched for the current provider +
  // worktree; `activeSkills` is the ordered stack that gets sent on the next
  // message (the chip row + autocomplete popover UI is driven by these). The
  // first skill rides through the single-valued `skillName` transport; the
  // rest ride as `[/skill: name]` markers prepended to the message text.
  const [availableSkills, setAvailableSkills] = useState<AgentSkill[]>([]);
  const [activeSkills, setActiveSkills] = useState<AgentSkill[]>(
    initialComposerDraft.skills
  );
  // Reset composer options before rendering the new view. SessionView stays
  // mounted across conversation switches within a worktree.
  const [draftViewKey, setDraftViewKey] = useState(composerDraftKey);
  if (draftViewKey !== composerDraftKey) {
    const draft = loadComposerDraft(composerDraftKey);
    setDraftViewKey(composerDraftKey);
    setMessage(draft.text);
    setActiveSkills(draft.skills);
    setProviderResolved(!sessionId);
    setPreferredProvider(draft.provider ?? "anita");
    setPreferredModel(sessionId ? "" : draft.model ?? "");
    setSelectedReasoningEffort(draft.reasoningEffort ?? "medium");
    setSelectedServiceTier(draft.serviceTier ?? "flex");
    setShowProviderPicker(false);
    setShowModelPicker(false);
  }
  const [skillPopoverOpen, setSkillPopoverOpen] = useState(false);
  const [skillHighlightIndex, setSkillHighlightIndex] = useState(0);
  // Ref to the highlighted skill option so keyboard navigation can scroll it
  // into view when the selection moves past the scrollable viewport (#216).
  const highlightedSkillRef = useRef<HTMLButtonElement | null>(null);
  // Caret position in the composer, used to scan the token under the caret so
  // the `/` picker opens from any position (not only the start of the input).
  const [caretPos, setCaretPos] = useState(0);
  // File/directory mentions. The `@` picker is the data-source side of the
  // composer (issue #312): the chips render above the textarea, the
  // resolved paths ride through to the backend on send, and the
  // deterministic `<mentions>` block the backend builds is persisted to
  // history so session replays are reproducible.
  const [activeMentions, setActiveMentions] = useState<FileMention[]>([]);
  // Line-range selection chips (issue #416): the user clicks lines in
  // a rendered diff and the gesture becomes a chip carrying the path,
  // the range, and a client-captured preview. The chip stack is
  // independent of `activeMentions` because the two have different
  // wire shapes (`path:start-end` vs `path`) and different preview
  // pipelines; merging them would have meant a single backend
  // resolver that branches on shape, which is harder to reason about
  // than two resolvers that produce two adjacent blocks.
  const [activeSelections, setActiveSelections] = useState<SelectionMention[]>(
    []
  );
  const [mentionPopoverOpen, setMentionPopoverOpen] = useState(false);
  const [mentionHighlightIndex, setMentionHighlightIndex] = useState(0);
  const [mentionCandidates, setMentionCandidates] = useState<
    { relativePath: string; type: "file" | "directory" }[]
  >([]);
  const [mentionCandidatesLoading, setMentionCandidatesLoading] = useState(false);
  const highlightedMentionRef = useRef<HTMLButtonElement | null>(null);
  // Caret to restore after a chip is applied and the textarea value changes.
  const pendingCaretRef = useRef<number | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const terminalRef = useRef<TerminalHandle | null>(null);
  const terminalRefs = useRef<Record<string, TerminalHandle | null>>({});
  const terminalTabsSavePendingRef = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  const hadVisibleFocusAdvanceRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const modelPickerRef = useRef<HTMLDivElement>(null);
  const reasoningEffortPickerRef = useRef<HTMLDivElement>(null);
  const providerPickerRef = useRef<HTMLDivElement>(null);
  const eventSourceRef = useRef<EventSource | null>(null);
  const streamingRef = useRef(streaming);
  const pendingAttachedSessionIdRef = useRef<string | null>(null);
  // Set when a focus-mode send originates from the new-thread composer
  // (no `sessionId` yet). The advance can't be scheduled until the stream
  // attaches and the brand-new session id is known (issue #120).
  const focusAdvanceOnAttachRef = useRef(false);
  const currentViewRef = useRef({
    projectId,
    worktreeId,
    sessionId,
  });
  const sendContextRef = useRef<{
    projectId: string;
    worktreeId?: string;
    sessionId?: string;
  } | null>(null);
  const viewMatchesStreamContext = (context: typeof sendContextRef.current) => {
    if (!context) return false;
    const currentView = currentViewRef.current;
    return (
      currentView.projectId === context.projectId &&
      currentView.worktreeId === context.worktreeId &&
      currentView.sessionId === context.sessionId
    );
  };
  const targetMatchesStreamContext = (
    context: typeof sendContextRef.current,
    target: { projectId: string; worktreeId?: string; sessionId?: string }
  ) => {
    if (!context) return false;
    return (
      target.projectId === context.projectId &&
      target.worktreeId === context.worktreeId &&
      target.sessionId === context.sessionId
    );
  };
  const hasComposerContext = activeSkills.length > 0 || composerAttachments.length > 0;
  const hasComposerContent = Boolean(message.trim()) || hasComposerContext;
  const enqueueInFlight = useRef(false);
  const composerSnapshot = useMemo(
    () => ({ message, composerAttachments, activeSkills, activeMentions, activeSelections }),
    [message, composerAttachments, activeSkills, activeMentions, activeSelections],
  );
  // An unchanged draft can be retried after a lost POST response. Editing
  // or clearing it starts a new submission, even for identical later text.
  const submissionId = useRef(initialComposerDraft.submissionId);
  const submissionKey = useRef(composerDraftKey);
  const latestComposer = useRef(composerSnapshot);
  useLayoutEffect(() => {
    if (submissionKey.current !== composerDraftKey) {
      submissionKey.current = composerDraftKey;
      submissionId.current = loadComposerDraft(composerDraftKey).submissionId;
    } else if (latestComposer.current !== composerSnapshot) {
      submissionId.current = undefined;
    }
    latestComposer.current = composerSnapshot;
  }, [composerDraftKey, composerSnapshot]);
  const composerHasDraftRef = useRef(false);
  composerHasDraftRef.current = Boolean(
    message || composerAttachments.length || activeSkills.length ||
    activeMentions.length || activeSelections.length
  );
  const preferredProviderAvailable = agentProviders.some(
    (provider) => provider.id === preferredProvider
  );
  const selectedProvider = !sessionId && providersLoaded && !preferredProviderAvailable
    ? agentProviders[0]?.id ?? preferredProvider
    : preferredProvider;
  const providerReady = providerResolved && (!!sessionId || (providersLoaded && agentProviders.length > 0));
  const savedModel = selectedProvider === preferredProvider ? preferredModel : "";
  const defaultModel = sessionId ? "" : agents.find((agent) => agent.id === selectedProvider)?.defaultModel ?? "";
  const catalog = useComposerModels(composerDraftKey, selectedProvider, providerReady, savedModel || defaultModel);
  const { models } = catalog;
  // If discovery itself fails, an existing session can still resume with its
  // own persisted model. A new composer can retry before choosing a model.
  const selectedModel = sessionId && catalog.failed ? savedModel : catalog.selectedModel;
  // Render the optimistic turn only in its originating view. Keep it
  // separate from persisted history, which also drives paging and replay.
  const [optimistic, setOptimistic] = useState<{ scope: typeof catalog.scope; event: AgentEvent }>();
  const settled = useMemo(() => settledSubmissions(events), [events]);
  const pendingTurn = optimistic?.scope === catalog.scope && !settled.has(optimistic.event.id)
    ? optimistic.event : undefined;
  useEffect(() => {
    if (optimistic && !pendingTurn) setOptimistic(undefined);
  }, [optimistic, pendingTurn]);
  const composerReady = catalog.ready && (!!sessionId || !catalog.failed);
  const composerScopeRef = useRef<typeof catalog.scope | null>(null);
  useLayoutEffect(() => {
    composerScopeRef.current = catalog.scope;
    return () => { composerScopeRef.current = null; };
  }, [catalog.scope]);
  const providerSupportsReasoningEffort = supportsReasoningEffort(selectedProvider);
  const providerSupportsServiceTier = supportsServiceTier(selectedProvider);
  const providerUsesNativeSteering = usesNativeSteering(selectedProvider);
  const providerSupportsAttachments = supportsAttachments(selectedProvider);
  const selectedModelEntry = models.find((m) => m.id === selectedModel);
  const modelSupportsAttachments = modelAcceptsAttachments(selectedModelEntry);
  const providerUsesImplicitAttachmentTypes =
    selectedProvider === "codex" || selectedProvider === "claude";
  const modelSupportsImages =
    providerUsesImplicitAttachmentTypes ||
    selectedModelEntry?.capabilities?.images === true;
  const modelSupportsFiles =
    providerUsesImplicitAttachmentTypes ||
    selectedModelEntry?.capabilities?.files === true;
  // Restrict the file picker to the mime types the selected model can accept.
  // For providers without per-model capabilities (codex/claude) we keep the
  // full list. For Anita models we filter down to whatever `anita models --json`
  // reports.
  const attachmentAcceptMimeTypes: string[] = (() => {
    if (!providerSupportsAttachments) return [];
    if (!selectedModelEntry) {
      return selectedProvider === "anita" ? [] : Array.from(SUPPORTED_ATTACHMENT_TYPES);
    }
    if (selectedProvider === "anita" && !selectedModelEntry.capabilities) return [];
    const types: string[] = [];
    for (const mimeType of SUPPORTED_ATTACHMENT_TYPES) {
      if (isImageMimeType(mimeType) && !modelSupportsImages) continue;
      if (!isImageMimeType(mimeType) && !modelSupportsFiles) continue;
      types.push(mimeType);
    }
    return types;
  })();
  const canAttachMore = providerSupportsAttachments && modelSupportsAttachments;
  const previewAvailable = isControllerAvailable();
  const previewProjectRoot = activeWorktree?.path ?? project?.path;
  const shouldPollChanges = terminalOpen || rightTab === "changes" || mobilePanel === "changes";
  // The PR tab is gated on `pullRequest != null`, so polling
  // matters whenever the panel could conceivably surface the tab.
  // The cadence matches `Changes` (~30s) when the tab is focused
  // — fast enough to catch merges / CI changes without thrashing
  // `gh` three times per minute. A slower cadence (90s) runs
  // while the panel is visible but parked on a different tab
  // (Terminal / Files / Changes / Preview) so a PR that appears
  // or closes while the user is elsewhere still makes the tab
  // button appear / disappear within ~90s — the previous "tab
  // focused only" gate stranded the user with a stale tab until
  // the view remounted (issue #387 review feedback).
  const prTabFocused =
    (terminalOpen && rightTab === "pr") || mobilePanel === "pr";
  // Discovery runs whenever the user is *anywhere except* the
  // agent / terminal view on mobile — `terminalOpen` already
  // gates desktop, and on mobile every non-agent view (including
  // the terminal view itself, since switching back to the agent
  // route is the user's likely next step) should keep the
  // 90-second cadence alive so a PR appearing or closing
  // surfaces within ~90s of the change (issue #387 review
  // feedback).
  const prDiscoveryActive =
    terminalOpen || mobilePanel !== "agent";
  // 30s when focused; 90s when discovery-only — the user only
  // notices the change when they switch to the PR tab, so a
  // slower cadence there is fine.
  const pullRequestPollIntervalMs = prTabFocused ? 30_000 : 90_000;
  const providerStatusMessage =
    !sessionId && providerLoadError
      ? providerLoadError
      : !sessionId && providersLoaded && agentProviders.length === 0
      ? "Selected agent provider is unavailable. Retry provider discovery."
      : null;
  const reasoningEffortOptions =
    selectedProvider === "claude"
      ? REASONING_EFFORT_OPTIONS.filter((option) =>
          CLAUDE_REASONING_EFFORTS.has(option.value)
        )
      : REASONING_EFFORT_OPTIONS;
  const terminalStorageKey = buildTerminalStorageKey(projectId, worktreeId);

  useEffect(() => {
    let cancelled = false;
    const stored = loadStoredTerminals(projectId, worktreeId);
    setTerminalTabs(stored.tabs);
    setActiveTerminalId(stored.activeId);
    terminalRef.current = terminalRefs.current[stored.activeId] ?? null;

    fetchTerminalTabs(projectId, worktreeId)
      .then((serverTabs) => {
        if (cancelled) return;
        const normalizedServerTabs = normalizeTerminalTabs(serverTabs);
        const shouldMigrateLocalTabs =
          normalizedServerTabs.length === 1 &&
          normalizedServerTabs[0].id === DEFAULT_TERMINAL_ID &&
          stored.tabs.some((tab) => tab.id !== DEFAULT_TERMINAL_ID);
        const nextTabs = shouldMigrateLocalTabs
          ? mergeTerminalTabs(normalizedServerTabs, stored.tabs)
          : normalizedServerTabs;

        setTerminalTabs(nextTabs);
        setActiveTerminalId((current) =>
          nextTabs.some((tab) => tab.id === current) ? current : nextTabs[0].id
        );

        if (shouldMigrateLocalTabs) {
          terminalTabsSavePendingRef.current = true;
          updateTerminalTabs(projectId, nextTabs, worktreeId).finally(() => {
            terminalTabsSavePendingRef.current = false;
          });
        }
      })
      .catch(() => {
        // Keep the local fallback when the shared terminal registry is unavailable.
      });

    return () => {
      cancelled = true;
    };
  }, [projectId, worktreeId]);

  useEffect(() => {
    terminalRef.current = terminalRefs.current[activeTerminalId] ?? null;
  }, [activeTerminalId, terminalTabs]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        terminalStorageKey,
        JSON.stringify({ tabs: terminalTabs, activeId: activeTerminalId })
      );
    } catch {}
  }, [terminalStorageKey, terminalTabs, activeTerminalId]);

  useEffect(() => {
    let cancelled = false;
    let timeoutId: number | null = null;

    const scheduleSync = (delayMs: number) => {
      if (cancelled) return;
      timeoutId = window.setTimeout(() => {
        void syncTerminalTabs();
      }, delayMs);
    };

    const syncTerminalTabs = async () => {
      if (cancelled) return;
      if (terminalTabsSavePendingRef.current) {
        scheduleSync(TERMINAL_TABS_POLL_INTERVAL_MS);
        return;
      }
      try {
        const nextTabs = normalizeTerminalTabs(await fetchTerminalTabs(projectId, worktreeId));
        if (cancelled) return;
        setTerminalTabs((current) => (terminalTabsEqual(current, nextTabs) ? current : nextTabs));
        setActiveTerminalId((current) =>
          nextTabs.some((tab) => tab.id === current) ? current : nextTabs[0].id
        );
        scheduleSync(TERMINAL_TABS_POLL_INTERVAL_MS);
      } catch {
        // Polling is best-effort; terminal tabs still work locally if this fails.
        if (!cancelled) scheduleSync(TERMINAL_TABS_POLL_ERROR_BACKOFF_MS);
      }
    };

    scheduleSync(TERMINAL_TABS_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      if (timeoutId !== null) window.clearTimeout(timeoutId);
    };
  }, [projectId, worktreeId]);

  const saveSharedTerminalTabs = (
    tabs: TerminalTab[],
    options?: { removeTerminalId?: string }
  ) => {
    terminalTabsSavePendingRef.current = true;
    updateTerminalTabs(projectId, tabs, worktreeId, options)
      .then((serverTabs) => {
        const normalizedTabs = normalizeTerminalTabs(serverTabs);
        setTerminalTabs((current) =>
          terminalTabsEqual(current, normalizedTabs) ? current : normalizedTabs
        );
        setActiveTerminalId((current) =>
          normalizedTabs.some((tab) => tab.id === current) ? current : normalizedTabs[0].id
        );
      })
      .catch(() => {
        // The local tab list remains usable; the next successful save/poll will converge.
      })
      .finally(() => {
        terminalTabsSavePendingRef.current = false;
      });
  };

  const handleTerminalRef = (terminalId: string, handle: TerminalHandle | null) => {
    terminalRefs.current[terminalId] = handle;
    if (terminalId === activeTerminalId) {
      terminalRef.current = handle;
    }
  };

  const handleAddTerminal = () => {
    const usedLabels = new Set(terminalTabs.map((tab) => tab.label));
    let nextNumber = terminalTabs.length + 1;
    while (usedLabels.has(`Terminal ${nextNumber}`)) nextNumber += 1;

    const nextTab = {
      id: makeTerminalId(),
      label: `Terminal ${nextNumber}`,
    };
    const nextTabs = [...terminalTabs, nextTab];
    setTerminalTabs(nextTabs);
    saveSharedTerminalTabs(nextTabs);
    setActiveTerminalId(nextTab.id);
    setRightTab("terminal");
    if (mobilePanel !== "agent") setMobilePanel("terminal");
  };

  const handleRunProjectScript = async () => {
    if (runScriptPending) return;
    setRunScriptPending(true);
    try {
      const result = await runProjectScript(projectId, worktreeId);
      const normalizedTabs = normalizeTerminalTabs(result.tabs);
      setTerminalTabs(normalizedTabs);
      setActiveTerminalId(result.terminalId);
      setRightTab("terminal");
      if (mobilePanel !== "agent") setMobilePanel("terminal");
      toast.success("Run script started");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to run project script");
    } finally {
      setRunScriptPending(false);
    }
  };

  const handleCloseTerminal = (terminalId: string) => {
    if (terminalTabs.length <= 1) return;
    terminalRefs.current[terminalId]?.close();
    const closingIndex = terminalTabs.findIndex((tab) => tab.id === terminalId);
    if (closingIndex === -1) return;
    const nextTabs = terminalTabs.filter((tab) => tab.id !== terminalId);
    if (activeTerminalId === terminalId) {
      const nextActive = nextTabs[Math.min(closingIndex, nextTabs.length - 1)] ?? nextTabs[0];
      setActiveTerminalId(nextActive.id);
    }
    setTerminalTabs(nextTabs);
    saveSharedTerminalTabs(nextTabs, { removeTerminalId: terminalId });
    terminalRefs.current[terminalId] = null;
  };

  useEffect(() => {
    streamingRef.current = streaming;
  }, [streaming]);

  useEffect(() => {
    const mediaQuery = window.matchMedia(MOBILE_COMPOSER_MEDIA_QUERY);
    const syncViewport = () => setIsMobileComposerViewport(mediaQuery.matches);
    syncViewport();
    mediaQuery.addEventListener("change", syncViewport);
    return () => mediaQuery.removeEventListener("change", syncViewport);
  }, []);

  // Mobile taps do not reliably populate a blur event's `relatedTarget`.
  // Collapsing from onBlur could therefore unmount an agent/model picker
  // between pointer-down and click. Treat the entire composer as one
  // interaction surface and collapse only on an explicit tap outside it.
  useEffect(() => {
    if (!isMobileComposerViewport || !composerHasFocus) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && composerRef.current?.contains(target)) return;
      setComposerHasFocus(false);
      setSkillPopoverOpen(false);
      setMentionPopoverOpen(false);
      setShowProviderPicker(false);
      setShowReasoningEffortPicker(false);
      setShowModelPicker(false);
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () => document.removeEventListener("pointerdown", handlePointerDown, true);
  }, [composerHasFocus, isMobileComposerViewport]);

  useEffect(() => {
    debugSessionIsolation("view.mounted", { projectId, worktreeId, sessionId });
    return () => {
      debugSessionIsolation("view.unmounted", { projectId, worktreeId, sessionId });
    };
  }, [projectId, worktreeId, sessionId]);

  // Drop desktop users straight into the composer whenever the active
  // session changes. Mobile intentionally starts with the compact one-line
  // composer and waits for a tap before expanding it and opening the keyboard.
  useEffect(() => {
    if (!sessionId) return;
    const textarea = textareaRef.current;
    if (!textarea || textarea.disabled) return;
    if (!composerLayout.autoFocusOnSessionChange) {
      textarea.blur();
      setComposerHasFocus(false);
      return;
    }
    textarea.focus();
  }, [composerLayout.autoFocusOnSessionChange, sessionId]);

  useEffect(() => {
    const isOriginatingCountdown =
      Boolean(focusAdvanceCountdown) &&
      focusAdvanceCountdown?.sentFromSessionId === sessionId;
    const textarea = textareaRef.current;

    if (isOriginatingCountdown) {
      hadVisibleFocusAdvanceRef.current = true;
      if (document.activeElement === textarea) {
        textarea?.blur();
      }
      return;
    }

    if (
      hadVisibleFocusAdvanceRef.current &&
      !isMobileComposerViewport &&
      sessionId &&
      textarea &&
      !textarea.disabled
    ) {
      textarea.focus();
    }
    hadVisibleFocusAdvanceRef.current = false;
  }, [focusAdvanceCountdown, isMobileComposerViewport, sessionId]);

  useEffect(() => {
    const isOriginatingCountdown =
      Boolean(focusAdvanceCountdown) &&
      focusAdvanceCountdown?.sentFromSessionId === sessionId;
    if (!isOriginatingCountdown || !focusAdvanceCountdown) return;

    // Mirror the central `useFocusShortcuts` "stay" chord so the
    // user can cancel a pending advance with their (possibly rebound)
    // Cmd/Ctrl+S even when focus is inside this session's composer. The
    // central hook also fires this path, but stopping propagation here
    // keeps the textarea free of literal `s` characters in case the
    // event reaches us first. See issue #235.
    const stayChord = parseChord(shortcutBindings?.focusStay ?? "ctrl-s");

    const handleStayShortcut = (event: KeyboardEvent) => {
      if (event.repeat) return;
      if (!stayChord) return;
      if (!matchesEvent(stayChord, event)) return;
      event.preventDefault();
      event.stopPropagation();
      focusAdvanceCountdown.onCancel();
    };

    window.addEventListener("keydown", handleStayShortcut, true);
    return () => window.removeEventListener("keydown", handleStayShortcut, true);
  }, [focusAdvanceCountdown, sessionId, shortcutBindings]);


  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;

    textarea.style.height = "auto";

    const computedStyle = window.getComputedStyle(textarea);
    const lineHeight = Number.parseFloat(computedStyle.lineHeight) || 20;
    const borderHeight =
      Number.parseFloat(computedStyle.borderTopWidth) +
      Number.parseFloat(computedStyle.borderBottomWidth);
    const paddingHeight =
      Number.parseFloat(computedStyle.paddingTop) +
      Number.parseFloat(computedStyle.paddingBottom);
    const maxLines = composerLayout.maxLines;
    const maxHeight = lineHeight * maxLines + paddingHeight + borderHeight;
    const nextHeight = Math.min(textarea.scrollHeight, maxHeight);

    textarea.style.height = `${nextHeight}px`;
    textarea.style.overflowY =
      maxLines > 1 && textarea.scrollHeight > maxHeight ? "auto" : "hidden";
  }, [composerLayout.maxLines, message]);

  // Mirror the composer draft (text + skill chips) to localStorage on change.
  // Skip while a steer is in flight: the composer is disabled and `message` is
  // forced to "" during that transition, which would otherwise clobber the
  // draft we're about to send. Clearing on a real send/steer is done
  // explicitly via clearComposerDraft.
  useEffect(() => {
    if (steerInProgress) return;
    if (message.length === 0 && activeSkills.length === 0) {
      clearComposerDraft(composerDraftKey);
      return;
    }
    const draft: ComposerDraft = { text: message, skills: activeSkills, submissionId: submissionId.current };
    // The agent + run options are only user-chosen (and thus worth restoring)
    // on the new-session view. For existing sessions these come from the
    // persisted session, so we don't mirror them into the draft.
    if (!sessionId) {
      const hasCatalog = catalog.ready && !catalog.failed;
      draft.provider = hasCatalog ? selectedProvider : preferredProvider;
      draft.model = hasCatalog ? selectedModel : preferredModel;
      draft.mode = selectedMode;
      draft.reasoningEffort = selectedReasoningEffort;
      draft.serviceTier = selectedServiceTier;
    }
    saveComposerDraft(composerDraftKey, draft);
  }, [
    message,
    activeSkills,
    composerSnapshot,
    composerDraftKey,
    steerInProgress,
    sessionId,
    selectedProvider,
    selectedModel,
    preferredProvider,
    preferredModel,
    catalog.ready,
    catalog.failed,
    selectedMode,
    selectedReasoningEffort,
    selectedServiceTier,
  ]);

  const attachToSession = (nextSessionId: string) => {
    debugSessionIsolation("stream.attachedToSession", {
      projectId,
      worktreeId,
      previousSessionId: sendContextRef.current?.sessionId,
      nextSessionId,
    });
    setActiveStreamSessionId(nextSessionId);
    sendContextRef.current = { projectId, worktreeId, sessionId: nextSessionId };
    if (currentViewRef.current.sessionId !== nextSessionId) {
      pendingAttachedSessionIdRef.current = nextSessionId;
      onSessionCreated(nextSessionId);
      // A focus-mode send from the new-thread composer couldn't schedule
      // the advance at send time (no session id yet). Now that the brand-new
      // session is pinned and identified, schedule it (issue #120).
      if (focusAdvanceOnAttachRef.current) {
        focusAdvanceOnAttachRef.current = false;
        onFocusAdvanceAfterSend?.(nextSessionId);
      }
    }
  };

  useEffect(() => {
    const requestedModel = savedModel || defaultModel;
    if (sessionId || !requestedModel || !models.length || models.some((model) => model.id === requestedModel)) return;
    const agentName = agentProviders.find((provider) => provider.id === selectedProvider)?.name ?? selectedProvider;
    toast.info(
      `Your default model for ${agentName} (${requestedModel}) is no longer available. Using ${models[0].name} for this session. Update it in Settings.`,
      { duration: 6000 }
    );
  }, [sessionId, savedModel, defaultModel, models, agentProviders, selectedProvider]);

  const loadAgentProviders = () => {
    setProvidersLoaded(false);
    setProviderLoadError(null);
    Promise.all([fetchAgentProviders(), fetchAgents()])
      .then(([providers, agentsList]) => {
        setAgentProviders(providers);
        setAgents(agentsList);
        if (providers.length === 0) {
          setProviderLoadError("No agent providers were found. Check your CLI installs and retry.");
        }

      })
      .catch(() => {
        setAgentProviders([]);
        setAgents([]);
        setProviderLoadError("Could not load agent providers. Retry before starting a session.");
      })
      .finally(() => setProvidersLoaded(true));
  };

  useEffect(() => {
    if (!providerSupportsReasoningEffort) {
      setShowReasoningEffortPicker(false);
    }
  }, [providerSupportsReasoningEffort]);

  useEffect(() => {
    if (
      selectedProvider === "claude" &&
      !CLAUDE_REASONING_EFFORTS.has(selectedReasoningEffort)
    ) {
      setSelectedReasoningEffort("medium");
    }
  }, [selectedProvider, selectedReasoningEffort]);

  useEffect(() => {
    loadAgentProviders();
  }, [sessionId]);

  useEffect(() => {
    // Resolve the worktree for this view. When no worktreeId is passed we fall
    // back to the project's main worktree so downstream consumers (preview
    // browser key, project root) always have a concrete worktree id/path.
    fetchWorktrees(projectId)
      .then((wts) =>
        setActiveWorktree(
          worktreeId
            ? wts.find((w) => w.id === worktreeId) ?? null
            : wts.find((w) => w.isMain) ?? null
        )
      )
      .catch(() => {});
  }, [projectId, worktreeId]);

  // Slash-command skill catalog for the current provider + cwd. We don't
  // surface this on the very first paint (it's not blocking) and we always
  // re-fetch when the user switches provider or worktree so the chip and
  // autocomplete reflect whatever's installed in that worktree.
  useEffect(() => {
    if (!providerReady) {
      setAvailableSkills([]);
      // The restored draft belongs to this view. Wait for its catalog
      // before deciding whether any chips actually need removing.
      return;
    }
    const cwd = activeWorktree?.path ?? project?.path ?? "";
    let cancelled = false;
    fetchAgentSkills(selectedProvider, cwd)
      .then((skills) => {
        if (cancelled) return;
        setAvailableSkills(skills);
        // Drop any active skills that no longer exist in the new catalog
        // (provider switch, worktree switch) so we don't send a stale name.
        setActiveSkills((current) => {
          const valid = current.filter((skill) => skills.some((entry) => entry.name === skill.name));
          return valid.length === current.length ? current : valid;
        });
      })
      .catch(() => {
        if (cancelled) return;
        setAvailableSkills([]);
        setActiveSkills((current) => current.length ? [] : current);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedProvider, activeWorktree?.path, project?.path, providerReady]);

  // When loading an existing session, restore the provider and model that were used
  useEffect(() => {
    // While a focus-mode auto-advance countdown is pending and we
    // are still on the originating session, don't touch the
    // in-flight state. The session hasn't actually changed yet (the
    // parent is about to navigate in FOCUS_ADVANCE_COUNTDOWN_MS),
    // and clearing pendingMessage / pendingAttachments / events
    // here is what made the user's message look "lost" before the
    // fix in #104. Bail out and let the session-change effect run
    // when the advance actually commits.
    if (
      focusAdvanceCountdown &&
      focusAdvanceCountdown.sentFromSessionId === sessionId
    ) {
      return;
    }

    let cancelled = false;
    const viewingActiveStream = targetMatchesStreamContext(sendContextRef.current, {
      projectId,
      worktreeId,
      sessionId,
    });
    if (!viewingActiveStream) {
      setStreamItems([]);
      setPendingMessage(null);
      setPendingAttachments([]);
    }

    if (sessionId) {
      setSessionTitle(undefined);
      // Show a centered spinner for the duration of the initial event fetch
      // and clear the previous session's events so the user never sees stale
      // transcript content while the new conversation loads. The first page
      // is tail-paginated (issue #404) so the spinner only needs to cover
      // the last-page read — measured in tens of ms even for a 1000-turn
      // conversation, but the spinner still helps on slow disks.
      setInitialEventsLoading(true);
      setLoadingEarlier(false);
      setReachedTranscriptStart(false);
      setSessionTranscript({ sessionId, events: [] });
      Promise.allSettled([
        fetchSession(projectId, sessionId, worktreeId),
        // Tail-paginated initial load: only the last `PAGE_SIZE` events
        // (plus a small overlap the server adds so the next-older
        // page's dedupe seam is correct). For a session with fewer
        // than `PAGE_SIZE` events the server returns the full
        // transcript; the client still runs the shared dedupe here so
        // a sub-page conversation gets the same collapse as the
        // full-transcript endpoint. The streaming/dismiss/approval
        // refetches keep using the full-transcript `fetchEvents`
        // because they need every event to rebuild `streamItems` and
        // the persisted timeline mirror.
        fetchEventsPage(projectId, sessionId, {
          limit: PAGE_SIZE,
          worktreeId,
        }).then((page) => sharedDedupeUserMessageEvents(page)),
        fetchActiveRuntimes(),
      ])
        .then(([sessionResult, eventsResult, runtimesResult]) => {
          if (cancelled) return;
          if (sessionResult.status === "fulfilled") {
            const session = sessionResult.value;
            setPreferredProvider(canonicalProviderId(session.provider));
            setPreferredModel(session.model ?? "");
            setProviderResolved(true);
            setSelectedReasoningEffort(session.reasoningEffort || "medium");
            setSelectedServiceTier(session.serviceTier || "flex");
            setSessionTitle(session.title);
            setTitleDialogOpen(false);
            // Branch-route unstarted flag (issue #364 + #381 P2).
            // Drives the composer pickers' lock — see the state
            // declaration above. Cleared by the server on the
            // user's first follow-up resume, so a future
            // `fetchSession` (after the resume) will set it back
            // to false on the next route / SessionView key change.
            setUnstarted(Boolean(session.unstarted));
          }

          if (eventsResult.status === "fulfilled") {
            commitEvents(sessionId, eventsResult.value);
          } else {
            commitEvents(sessionId, []);
          }
          // Initial load is done — clear the spinner regardless of success
          // or failure. Subsequent refetches during streaming / dismiss /
          // approval don't toggle this flag, so the spinner won't flicker.
          setInitialEventsLoading(false);

          if (runtimesResult.status === "fulfilled") {
            const active = runtimesResult.value.some(
              (entry) => entry.sessionId === sessionId && entry.active,
            );
            setStreaming(active);
          } else {
            setStreaming(false);
          }
        });
    } else {
      setSessionTitle(undefined);
      setTitleDialogOpen(false);
      setSessionTranscript({ sessionId: null, events: [] });
      setStreamItems([]);
      setStreaming(false);
      setInitialEventsLoading(false);
      setLoadingEarlier(false);
      setReachedTranscriptStart(false);
    }
    setActiveStreamSessionId(sessionId ?? null);
    setUserInputDraft({});
    return () => {
      cancelled = true;
    };
  }, [projectId, sessionId, worktreeId, focusAdvanceCountdown]);

  // Open the rename dialog, seeding the draft with the current title.
  const openTitleDialog = useCallback(() => {
    if (!sessionId) return;
    setTitleDraft(sessionTitle ?? "");
    setTitleDialogOpen(true);
  }, [sessionId, sessionTitle]);

  // Persist the edited title from the rename dialog. Optimistically updates
  // local state and rolls back if the request fails.
  const commitTitle = useCallback(async () => {
    if (!sessionId) return;
    const next = titleDraft.trim();
    if (next === (sessionTitle ?? "")) {
      setTitleDialogOpen(false);
      return;
    }
    const previous = sessionTitle;
    setSavingTitle(true);
    setSessionTitle(next || undefined);
    try {
      await updateSessionTitle(projectId, sessionId, next, worktreeId);
      setTitleDialogOpen(false);
      // Let the parent refresh views (sidebar, focus queue) that cache the
      // title separately from this component.
      onTitleChange?.();
    } catch (err) {
      setSessionTitle(previous);
      toast.error(
        err instanceof Error ? err.message : "Failed to rename conversation",
      );
    } finally {
      setSavingTitle(false);
    }
  }, [projectId, sessionId, worktreeId, titleDraft, sessionTitle, onTitleChange]);

  // Reload the persisted message queue for whichever session this view is
  // bound to. The server owns the queue; this keeps the rendered list and
  // the "promote first enqueued to steer" shortcut in sync.
  const queueRevision = useRef(0);
  const queueRefreshInFlightRef = useRef(new Set<string>());
  const queueTargetKeyRef = useRef("");
  queueTargetKeyRef.current = `${projectId}:${activeStreamSessionId ?? sessionId ?? ""}`;
  const refreshQueue = useCallback(async () => {
    const targetSessionId = activeStreamSessionId ?? sessionId;
    if (!targetSessionId) {
      setQueue([]);
      return;
    }
    const targetKey = `${projectId}:${targetSessionId}`;
    if (queueRefreshInFlightRef.current.has(targetKey)) return;
    queueRefreshInFlightRef.current.add(targetKey);
    const revision = queueRevision.current;
    try {
      const nextQueue = await fetchSessionQueue(projectId, targetSessionId);
      if (queueTargetKeyRef.current === targetKey && revision === queueRevision.current) setQueue(nextQueue);
    } catch {
      // A missing/unreadable queue is treated as empty — non-fatal.
    } finally {
      queueRefreshInFlightRef.current.delete(targetKey);
    }
  }, [projectId, activeStreamSessionId, sessionId]);

  useEffect(() => {
    void refreshQueue();
  }, [refreshQueue]);

  useEffect(() => {
    queueRef.current = queue;
  }, [queue]);

  // Generated follow-ups live in the focus panel; the composer shows
  // messages the user typed while the current turn was running.
  const visibleQueue = useMemo(
    () => filterVisibleQueue(queue).filter(item => !item.submissionId ||
      (item.submissionId !== pendingTurn?.id && !settled.has(item.submissionId))),
    [queue, pendingTurn, settled],
  );

  // Reflect server-driven runs for the viewed session. The server drains the
  // queue on its own (issue #113), so when it starts the next run we won't
  // have an EventSource for it — detect the active runtime here, flip into
  // the streaming state (the event poller then shows progress), and keep the
  // queue list fresh as it drains. We never set streaming false here; the
  // streaming-gated poller owns that.
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    let inFlight = false;
    const tick = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        if (eventSourceRef.current || streamingRef.current) {
          void refreshQueue();
          return;
        }
        const runtimes = await fetchActiveRuntimes();
        if (cancelled) return;
        const active = runtimes.some(
          (entry) => entry.sessionId === sessionId && entry.active
        );
        if (active) {
          nativeSteerStateRef.current = "unknown";
          setStreaming(true);
        }
        void refreshQueue();
      } catch {
        // Ignore transient polling failures.
      } finally {
        inFlight = false;
      }
    };
    const interval = window.setInterval(tick, 2000);
    void tick();
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [sessionId, refreshQueue]);

  useEffect(() => {
    if (!sessionId) return;
    if (!streaming) return;
    // While our own SSE is feeding this view, let it drive updates. Once it
    // closes (e.g. the live turn ended but the server keeps draining the
    // queue), `ownStreamActive` flips false and this effect re-runs to poll
    // events for the server-driven runs (#113).
    if (
      ownStreamActive &&
      targetMatchesStreamContext(sendContextRef.current, {
        projectId,
        worktreeId,
        sessionId,
      })
    ) {
      return;
    }

    let cancelled = false;
    let inFlight = false;
    const poll = async () => {
      if (inFlight) return;
      inFlight = true;
      const streamGeneration = streamGenerationRef.current;
      try {
        // Read the coordinator transcript after sampling runtime. Otherwise
        // a final idle sample can stop polling with a pre-completion history.
        const runtimeRequest = fetchActiveRuntimes();
        if (isCoordinator) await runtimeRequest;
        // Read placement before history. If a row has drained, the subsequent
        // history read can replace the bubble in the same render.
        const placement = pendingTurn && !enqueueInFlight.current
          ? await fetchQueueSnapshot(projectId, sessionId, pendingTurn.id)
          : undefined;
        const [evts, runtimes] = await Promise.all([
          fetchEvents(projectId, sessionId, worktreeId),
          runtimeRequest,
        ]);
        if (cancelled || streamGeneration !== streamGenerationRef.current) return;
        commitEvents(sessionId, evts);
        const replacePending = placement?.waiting || placement?.pending === false;
        if (placement && replacePending) {
          queueRevision.current += 1;
          setQueue(placement.queue);
          setOptimistic(undefined);
        }
        const isActive = runtimes.some(
          (entry) => entry.sessionId === sessionId && entry.active,
        );
        if (isActive) {
          nativeSteerStateRef.current = "unknown";
        }
        if (!isActive) {
          // An emulated steer (Claude/Anita) on a run this component is only
          // watching via polling — not its own SSE — resumes here once the
          // stopped process goes inactive.
          if (
            steerInProgressRef.current &&
            pendingSteerRef.current &&
            pendingSteerRef.current.sessionId === sessionId &&
            sessionId
          ) {
            const pendingSteer = pendingSteerRef.current;
            const steerText = pendingSteer.text;
            pendingSteerRef.current = null;
            steerInProgressRef.current = false;
            setSteerInProgress(false);
            streamingRef.current = false;
            void startAgentStream(
              steerText,
              steerText,
              undefined,
              sessionId,
              undefined,
              undefined,
              { skillName: undefined },
              // Chips snapshotted in `handleSteer` (issues #312, #416).
              pendingSteer.mentions,
              pendingSteer.selections
            );
            return;
          }
          // A receipt can precede provider startup. Keep polling through
          // idle samples until the matching event (or skip error) arrives.
          if (!pendingTurn || replacePending || settledSubmissions(evts).has(pendingTurn.id)) {
            setStreaming(false);
          }
          setPendingMessage((current) =>
            pendingMessageAfterRefresh(
              current, evts, pendingMessageAfterEventIdRef.current, pendingSentMessageRef.current
            )
          );
          if (
            pendingMessageAfterRefresh(
              pendingMessageRef.current,
              evts,
              pendingMessageAfterEventIdRef.current,
              pendingSentMessageRef.current
            ) === null
          ) {
            setPendingAttachments([]);
            setStreamItems((prev) => hideReplayedCodexSteers(
              prev.filter((item) => item.type === "user_message" && item.eventId),
              evts,
            ));
          }
        }
      } catch {
        if (!cancelled && !isCoordinator && streamGeneration === streamGenerationRef.current) {
          setStreaming(false);
        }
      } finally {
        inFlight = false;
      }
    };
    const interval = window.setInterval(() => {
      void poll();
    }, 1500);

    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [projectId, sessionId, worktreeId, streaming, ownStreamActive, composerReady, isCoordinator, pendingTurn?.id]);

  // Track current session and manage stream visibility on session switch
  useLayoutEffect(() => {
    const prevSessionId = currentViewRef.current.sessionId;
    const prevProjectId = currentViewRef.current.projectId;
    const prevWorktreeId = currentViewRef.current.worktreeId;
    currentViewRef.current = {
      projectId,
      worktreeId,
      sessionId,
    };
    if (
      pendingAttachedSessionIdRef.current &&
      pendingAttachedSessionIdRef.current === sessionId
    ) {
      pendingAttachedSessionIdRef.current = null;
    }

    debugSessionIsolation("view.changed", {
      prevProjectId,
      prevWorktreeId,
      prevSessionId,
      projectId,
      worktreeId,
      sessionId,
      streamContext: sendContextRef.current,
      hasEventSource: !!eventSourceRef.current,
    });

    if (eventSourceRef.current && sendContextRef.current) {
      const viewingOriginStream = viewMatchesStreamContext(sendContextRef.current);

      if (!viewingOriginStream) {
        debugSessionIsolation("view.hidStreamingUi", {
          projectId,
          worktreeId,
          sessionId,
          streamContext: sendContextRef.current,
        });
        // The server keeps the run alive after an SSE disconnect. Release
        // this view's subscription so a second session in the same worktree
        // cannot share its refs or receive events from the old stream.
        const pendingSteer = pendingSteerRef.current;
        if (
          steerInProgressRef.current &&
          pendingSteer &&
          pendingSteer.sessionId === sendContextRef.current.sessionId
        ) {
          continueEmulatedSteerInBackground(
            eventSourceRef.current,
            pendingSteer,
            startSession,
            (completedSessionId) => onBackgroundComplete?.(completedSessionId),
            (error) => toast.error(`Could not resume steer in ${pendingSteer.sessionId.slice(0, 8)}: ${error.message}`),
          );
          pendingSteerRef.current = null;
          steerInProgressRef.current = false;
          setSteerInProgress(false);
        } else {
          eventSourceRef.current.close();
        }
        eventSourceRef.current = null;
        sendContextRef.current = null;
        pendingAttachedSessionIdRef.current = null;
        focusAdvanceOnAttachRef.current = false;
        streamingRef.current = false;
        setOwnStreamActive(false);
        setStreaming(false);
        setPendingMessage(null);
        setPendingAttachments([]);
        setStreamItems([]);
      } else if (prevSessionId !== sessionId) {
        debugSessionIsolation("view.restoredStreamingUi", {
          projectId,
          worktreeId,
          sessionId,
        });
        // Navigated back to the streaming session — restore indicator
        setStreaming(true);
      }
    }
  }, [projectId, worktreeId, sessionId]);

  // Cleanup EventSource on unmount
  useEffect(() => {
    return () => {
      eventSourceRef.current?.close();
    };
  }, []);

  useEffect(() => {
    stickToBottomRef.current = true;
    bottomRef.current?.scrollIntoView({ behavior: "auto" });
  }, [sessionId]);

  useEffect(() => {
    if (!stickToBottomRef.current) return;
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [events, streamItems]);

  // The user message bubble appears in the DOM the moment they hit send,
  // but until now nothing nudged the scroll container to follow it. If the
  // user was already pinned to the bottom the new bubble was added *below*
  // the visible viewport (browsers don't auto-shift scrollTop when content
  // grows at the end) and stayed hidden until the agent's first stream
  // event tripped the [events, streamItems] effect above. Scroll on the
  // pending-message transition so the user can see their own message right
  // away; once the run kicks off, the stream effect takes over for the
  // rest of the turn. Behavior is `auto` (not `smooth`) so the bubble is
  // visible before the browser paints the next frame, which prevents a
  // single-frame flash of the chat scrolled away from the user's message.
  useLayoutEffect(() => {
    if (!pendingMessage && !pendingTurn) return;
    if (!stickToBottomRef.current) return;
    bottomRef.current?.scrollIntoView({ behavior: "auto" });
  }, [pendingMessage, pendingTurn?.id]);

  // Bumped on every session change. In-flight "load earlier" fetches
  // snapshot the current generation when they start; a late-arriving
  // page whose generation no longer matches is discarded so we don't
  // paint events for the wrong session.
  const sessionGenerationRef = useRef(0);
  useEffect(() => {
    sessionGenerationRef.current += 1;
  }, [sessionId]);

  // Shared "load earlier one page" helper. Both the scroll-to-top
  // trigger in `handleScroll` and the viewport-underflow effect below
  // call into this so the stitch / scroll-position preservation /
  // session-cancel logic lives in one spot. Returns a Promise that
  // resolves once the state has been applied (or the latch flipped)
  // so the overflow effect can chain back-to-back fetches.
  //
  // PR review P1 round 2 from chatgpt-codex-connector on #405:
  // when the initial tail-only page is shorter than the viewport
  // (e.g. the tail is a collapsed `WorkingBlock` of tool calls),
  // the scroll handler never fires because there's nothing to
  // scroll. We also auto-need on overflow below; both call sites
  // share this helper so the dedupe / scroll-preserve / session-
  // cancel logic stays in lockstep.
  //
  // `eventsRef` is read inside the function so the chained
  // overflow-loop sees the latest `events` after each `setEvents`
  // commit (not the value captured at fetch start). Without the
  // ref the chain would build on a stale snapshot and mis-stitch
  // the seam.
  const loadEarlierOnePage = async (): Promise<boolean> => {
    const el = scrollContainerRef.current;
    if (!el || !sessionId) return false;
    const currentEvents = eventsRef.current;
    const anchor = currentEvents[0]?.id;
    if (!anchor) return false;
    const myGeneration = sessionGenerationRef.current;
    setLoadingEarlier(true);
    // Snapshot the scroll height *before* the prepend so we can
    // restore the user's reading position: after the new page is
    // prepended the same scrollTop now sits further down the
    // timeline. We re-apply on the next frame so the prepend has
    // actually landed in the DOM. (The auto-load effect doesn't
    // care about scrollTop — the user is at scrollTop=0 already —
    // but the scroll handler does, and sharing the helper means
    // the auto-load also gracefully handles the case where the
    // user scrolled down a tiny bit before the next render.)
    const previousScrollHeight = el.scrollHeight;
    try {
      const page = await fetchEventsPage(projectId, sessionId, {
        limit: PAGE_SIZE,
        before: anchor,
        worktreeId,
      });
      if (myGeneration !== sessionGenerationRef.current) {
        // Session switched mid-fetch — discard so we don't paint
        // events for the wrong session.
        return false;
      }
      if (page.length === 0) {
        setReachedTranscriptStart(true);
        return false;
      }
      // Read the live events again (the awaited fetch may have
      // raced with another chain iteration) so the seam context
      // matches the in-flight `events` we'll prepend against.
      const liveEvents = eventsRef.current;
      const stitch = stitchPaginatedEvents(
        page,
        liveEvents.slice(0, TAIL_DEDUPE_OVERLAP),
      );
      if (stitch.noMoreOlderEvents) {
        setReachedTranscriptStart(true);
        return false;
      }
      commitEvents(sessionId, (prev) => {
        // Drop the loaded-page head entries consumed by dedupe so
        // the seam collapses to a single canonical event. The
        // merged event lives in `stitch.newPage` (the round-1
        // fix preserved it; the round-2 fix here also drops the
        // duplicate echo from the loaded page). The functional
        // updater + ref means the chained overflow-loop sees the
        // committed value at each step.
        //
        // `consumedHeadIds` is empty when no dedupe happened, so
        // the head is preserved verbatim — the round-1 behavior.
        const tail = prev.filter((e) => !stitch.consumedHeadIds.has(e.id));
        return [...stitch.newPage, ...tail];
      });
      // Restore the user's reading position. The auto-load effect
      // and the scroll handler both benefit when the user is
      // somewhere in the middle of the timeline. We no-op when
      // scrollTop is already 0 (the common auto-load case) because
      // there's nothing to preserve.
      requestAnimationFrame(() => {
        const after = scrollContainerRef.current;
        if (!after) return;
        if (after.scrollTop === 0) return;
        const heightDelta = after.scrollHeight - previousScrollHeight;
        after.scrollTop = after.scrollTop + heightDelta;
      });
      return true;
    } catch {
      // Swallow — the user can scroll again to retry. Don't
      // set reachedTranscriptStart; the failure is recoverable.
      return false;
    } finally {
      if (myGeneration === sessionGenerationRef.current) {
        setLoadingEarlier(false);
      }
    }
  };

  const handleScroll = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distanceFromBottom < 80;
    // Trigger a tail-paginated "load earlier" fetch when the user
    // reaches the top of the currently-loaded page (issue #404).
    // `el.scrollTop <= 32` is the practical "I scrolled to the top"
    // band; using a small threshold so the fetch fires before the
    // user starts complaining about a stalled scroll. We guard
    // against re-entry: `reachedTranscriptStart` flips true on the
    // first fetch that returned an empty result (no more events in
    // the file), so subsequent scrolls to the top do nothing.
    if (
      sessionId &&
      !reachedTranscriptStart &&
      !loadingEarlier &&
      !initialEventsLoading &&
      el.scrollTop <= 32 &&
      events.length > 0
    ) {
      void loadEarlierOnePage();
    }
  };

  /**
   * Smoothly scroll the conversation to the bottom and re-arm the
   * stick-to-bottom auto-scroll. Wired to the JumpToBottomButton's
   * click — the user is explicitly asking to return to the latest
   * message, so we both (a) snap the viewport there with a smooth
   * animation and (b) flip `stickToBottomRef.current` back to true
   * so the existing `[events, streamItems]` effect (and the
   * pending-message effect) keep the chat pinned as the rest of the
   * run streams in.
   *
   * `useCallback` keeps the same function identity across renders so
   * JumpToBottomButton's `onClick` prop doesn't churn and force an
   * unnecessary re-render of the child. The dependency list is
   * intentionally empty — both refs are stable across the
   * component's lifetime, just like the rest of the scroll handlers
   * in this file.
   */
  const scrollToBottom = useCallback(() => {
    stickToBottomRef.current = true;
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, []);

  // Viewport-underflow auto-load (PR review P1 round 2 from
  // chatgpt-codex-connector on #405). The initial tail-only page can
  // be shorter than the viewport — `groupEventsForRender` collapses
  // consecutive tool/reasoning events into a single short working
  // group, so even a long session can paint a tail shorter than the
  // screen. When that happens the scroll container has no scrollbar,
  // no scroll events fire, and the user is stranded looking at just
  // the bottom of the timeline with no way to reach older events.
  //
  // After every render that touches `events` we measure the scroll
  // container's overflow. If it isn't (or barely) overflowing, kick
  // off another `loadEarlierOnePage`. The chain runs until either
  // (a) the container overflows (visible scrollbar appears, the
  // user can scroll to the top), (b) `reachedTranscriptStart`
  // latches (the file's head is reached), or (c) we hit a defensive
  // max-page cap so the chain can't run forever on an
  // infinite-growing session.
  //
  // The cap defaults to 10 pages × PAGE_SIZE events = 1000 events,
  // which matches the issue #404 acceptance-criteria reference point
  // ("a 1000-turn conversation paints within ~250ms"). Sessions
  // longer than 1000 events still get the first PAGE_SIZE painted
  // fast; the user sees a "Load earlier" affordance below the cap
  // ceiling (the scroll handler) to continue manually.
  const AUTOLOAD_MAX_PAGES = 10;
  const autoloadInFlightRef = useRef(false);
  useEffect(() => {
    if (!sessionId) return;
    if (initialEventsLoading) return;
    if (reachedTranscriptStart) return;
    if (events.length === 0) return;
    if (autoloadInFlightRef.current) return;
    const el = scrollContainerRef.current;
    if (!el) return;
    // A scrollHeight within 1px of clientHeight means no
    // overflow — the user can't scroll up to trigger the
    // scroll handler. `> 1` (rather than `> 0`) defends against
    // sub-pixel rounding in the browser's layout pass.
    const overflows = el.scrollHeight - el.clientHeight > 1;
    if (overflows) return;
    autoloadInFlightRef.current = true;
    (async () => {
      let pages = 0;
      try {
        while (pages < AUTOLOAD_MAX_PAGES) {
          const container = scrollContainerRef.current;
          if (!container) break;
          if (container.scrollHeight - container.clientHeight > 1) {
            // The newest render already overflows (the previous
            // page made it big enough). Stop the chain.
            break;
          }
          pages += 1;
          const more = await loadEarlierOnePage();
          if (!more) break;
        }
      } finally {
        autoloadInFlightRef.current = false;
      }
    })();
  }, [events, initialEventsLoading, sessionId]);

  // Poll git diff for the Changes tab
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      fetchGitDiff(projectId, worktreeId)
        .then(({ diff }) => {
          if (!cancelled) {
            setGitDiffFiles(parseFullGitDiff(diff));
            setGitDiffLoaded(true);
          }
        })
        .catch(() => { if (!cancelled) setGitDiffLoaded(true); });
    };
    load();
    if (!shouldPollChanges) {
      return () => { cancelled = true; };
    }
    const interval = setInterval(load, 3000);
    return () => { cancelled = true; clearInterval(interval); };
  }, [projectId, worktreeId, shouldPollChanges]);

  // Poll branch diff for the Changes tab (PR view)
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      fetchBranchDiff(projectId, worktreeId)
        .then(({ diff }) => { if (!cancelled) setBranchDiffFiles(parseFullGitDiff(diff)); })
        .catch(() => {});
    };
    load();
    if (!shouldPollChanges) {
      return () => { cancelled = true; };
    }
    const interval = setInterval(load, 5000);
    return () => { cancelled = true; clearInterval(interval); };
  }, [projectId, worktreeId, shouldPollChanges]);

  // Poll the branch's PR, in any state (issues #387, #436). Two-tier cadence:
  //   - 30s while the PR tab is focused (focusedPoll = true).
  //   - 90s while the panel is visible but parked on a different
  //     tab (discoveryPoll = true) — keeps the tab button's
  //     presence in sync without spawning three `gh` calls per
  //     minute for users who never look at the PR panel.
  // Both modes share the same `load()` body; the only difference
  // is the interval. The effect re-subscribes when either flag
  // flips, so a focused user who parks on Terminal drops to the
  // 90s cadence (and back up on the next PR-tab focus).
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      fetchPullRequest(projectId, worktreeId)
        .then(({ pr }) => { if (!cancelled) setPullRequest(pr); })
        .catch(() => { /* keep last known value on transient blips */ });
    };
    load();
    if (!prTabFocused && !prDiscoveryActive) {
      return () => { cancelled = true; };
    }
    const interval = setInterval(load, pullRequestPollIntervalMs);
    return () => { cancelled = true; clearInterval(interval); };
  }, [
    projectId,
    worktreeId,
    prTabFocused,
    prDiscoveryActive,
    pullRequestPollIntervalMs,
  ]);

  // Auto-switch away from the PR tab when the branch no longer has
  // a PR at all (e.g., the branch changed). Mirrors the Changes
  // tab auto-hide behavior above. The endpoint resolves the default
  // worktree when `worktreeId` is unset (e.g., the project root
  // surface), so the cleanup runs even in that case — otherwise the
  // tab button disappears but `rightTab` stays at `"pr"` and the
  // right panel goes blank (issue #387 review feedback).
  useEffect(() => {
    if (
      pullRequest === null &&
      (rightTab === "pr" || mobilePanel === "pr")
    ) {
      setRightTab("terminal");
      if (mobilePanel === "pr") setMobilePanel("terminal");
    }
  }, [pullRequest, rightTab, mobilePanel]);

  // The Task tab only exists while the session belongs to a task.
  useEffect(() => {
    if (task === null && (rightTab === "task" || mobilePanel === "task")) {
      setRightTab("terminal");
      if (mobilePanel === "task") setMobilePanel("terminal");
    }
  }, [task, rightTab, mobilePanel]);

  // Auto-switch away from Changes tab when there are no changes
  useEffect(() => {
    if (gitDiffLoaded && gitDiffFiles.length === 0 && branchDiffFiles.length === 0 && rightTab === "changes") {
      setRightTab("terminal");
      if (mobilePanel === "changes") setMobilePanel("terminal");
    }
  }, [gitDiffLoaded, gitDiffFiles.length, branchDiffFiles.length, rightTab, mobilePanel]);

  const addComposerFiles = (files: FileList | File[]) => {
    const nextFiles = Array.from(files);
    if (nextFiles.length === 0) return;
    setAttachmentError(null);

    setComposerAttachments((prev) => {
      const next = [...prev];
      let totalSize = next.reduce((sum, item) => sum + item.file.size, 0);
      for (const file of nextFiles) {
        const fileName = getFileDisplayName(file);
        const mimeType = getFileMimeType(file);
        if (next.length >= MAX_ATTACHMENT_COUNT) {
          setAttachmentError(`Attach up to ${MAX_ATTACHMENT_COUNT} files`);
          break;
        }
        if (!SUPPORTED_ATTACHMENT_TYPES.has(mimeType)) {
          setAttachmentError(`${fileName} is not a supported file type`);
          continue;
        }
        if (isImageMimeType(mimeType) && !modelSupportsImages) {
          setAttachmentError(
            `The selected model does not support image attachments`
          );
          continue;
        }
        if (!isImageMimeType(mimeType) && !modelSupportsFiles) {
          setAttachmentError(
            `The selected model does not support file attachments`
          );
          continue;
        }
        if (file.size > MAX_ATTACHMENT_SIZE) {
          setAttachmentError(`${fileName} is larger than 15 MB`);
          continue;
        }
        if (totalSize + file.size > MAX_ATTACHMENT_TOTAL_SIZE) {
          setAttachmentError("Attachments are larger than 35 MB total");
          break;
        }
        totalSize += file.size;
        next.push({
          id: `${fileName}-${file.size}-${file.lastModified}-${makeClientId("attachment")}`,
          file,
          previewUrl: PREVIEWABLE_IMAGE_TYPES.has(mimeType)
            ? URL.createObjectURL(file)
            : undefined,
        });
      }
      return next;
    });
  };

  const removeComposerAttachment = (id: string) => {
    setComposerAttachments((prev) => {
      const target = prev.find((attachment) => attachment.id === id);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((attachment) => attachment.id !== id);
    });
  };

  const uploadComposerAttachments = async () => {
    if (composerAttachments.length === 0) return [];
    const uploads = await Promise.all(
      composerAttachments.map(async ({ file }) => ({
        name: getFileDisplayName(file),
        mimeType: getFileMimeType(file),
        size: file.size,
        data: await fileToBase64(file),
      }))
    );
    return uploadSessionAttachments(projectId, uploads, worktreeId);
  };

  // Slash-command filtering. The popover opens whenever the token under the
  // caret looks like a `/<skill>` invocation (any position, not only the
  // start of the input). Typing more after `/` narrows the list to skills
  // whose name *starts with* the typed token; an empty filter shows every
  // skill.
  const skillQuery = useMemo(
    () => parseSkillTokenAtCaret(message, caretPos),
    [message, caretPos]
  );
  const isSkillActive = useCallback(
    (skill: AgentSkill) => activeSkills.some((s) => s.name === skill.name),
    [activeSkills]
  );
  const filteredSkills = useMemo(() => {
    if (skillQuery === null) return [];
    // Every skill in `availableSkills` is now user-invokable. The
    // server sorts the list by scope (`unified` → `user`/`repo`/`system`
    // → `controller`), so the picker groups them visually via the scope
    // badge rendered next to the name.
    const needle = skillQuery.token.toLowerCase();
    if (!needle) return availableSkills;
    return availableSkills.filter((entry) =>
      entry.name.toLowerCase().startsWith(needle)
    );
  }, [availableSkills, skillQuery]);
  // Popover visibility: open while a `/` query is in progress and at least
  // one candidate exists. Keep the highlight index in range whenever the
  // filtered list changes.
  useEffect(() => {
    if (skillQuery !== null && filteredSkills.length > 0) {
      setSkillPopoverOpen(true);
      setSkillHighlightIndex((current) =>
        Math.min(current, filteredSkills.length - 1)
      );
    } else {
      setSkillPopoverOpen(false);
    }
  }, [skillQuery, filteredSkills.length]);
  // Keep the highlighted option visible as arrow keys move the selection past
  // the scrollable viewport (#216). `nearest` avoids jumping the list when the
  // item is already on screen.
  useEffect(() => {
    if (!skillPopoverOpen) return;
    highlightedSkillRef.current?.scrollIntoView({ block: "nearest" });
  }, [skillHighlightIndex, skillPopoverOpen]);

  /**
   * Add the chosen skill to the active stack and strip the in-progress
   * `/<token>` from the textarea. Adding the same skill twice is a no-op.
   * Returns the cleaned message so the keyboard handler can reuse it for the
   * exact-match submit path.
   */
  const addSkillToStack = useCallback(
    (skill: AgentSkill): string | null => {
      if (skillQuery === null) return null;
      const { message: newMessage, caret } = removeSkillToken(message, skillQuery);
      setMessage(newMessage);
      pendingCaretRef.current = caret;
      setActiveSkills((prev) =>
        prev.some((s) => s.name === skill.name) ? prev : [...prev, skill]
      );
      setSkillPopoverOpen(false);
      textareaRef.current?.focus();
      return newMessage;
    },
    [skillQuery, message]
  );

  const removeSkill = useCallback((index: number) => {
    setActiveSkills((prev) => prev.filter((_, i) => i !== index));
    textareaRef.current?.focus();
  }, []);

  const clearAllSkills = useCallback(() => {
    setActiveSkills([]);
    textareaRef.current?.focus();
  }, []);

  // File-mention picker. The popover opens whenever the token under the
  // caret looks like an `@<path>` invocation (any position, not only the
  // start of the input). The candidate list is a flat file index of
  // the active worktree (fetched via `fetchSourceIndex` — bounded by
  // the server's depth/limit caps and a denylist of directories that
  // should never be mentioned: `node_modules`, `.git`, build outputs,
  // …) and fuzzy-matched against the typed needle. Fetching a single
  // flat list lets a user type `@lib` and see `client/src/lib/...`
  // without the picker having to first descend into `client/src/`.
  // The index is scoped to the active worktree by the server, which is
  // the same boundary check the file-tree pane uses (issue #312
  // acceptance criteria: "scoped to the active worktree").
  const mentionQuery = useMemo(
    () => parseMentionTokenAtCaret(message, caretPos),
    [message, caretPos]
  );
  const isMentionActive = useCallback(
    (mention: { relativePath: string }) =>
      activeMentions.some((entry) => entry.path === mention.relativePath),
    [activeMentions]
  );
  // Index cache keyed by project+worktree. The walk is bounded but
  // still a few hundred entries on a real repo, so re-fetching on
  // every keystroke would be wasteful. The cache is invalidated on
  // project/worktree change (the effect below).
  const mentionIndexKeyRef = useRef<string | null>(null);
  const mentionIndexAbortRef = useRef<AbortController | null>(null);
  // `truncated` flags an index that hit the server's node cap. The
  // picker surfaces this as a hint so the user knows the list is
  // not exhaustive (issue #312 follow-up: "nested files and folders
  // are not listed" — the truncation flag is the picker-side signal
  // for when the recursion was cut short).
  const [mentionIndexTruncated, setMentionIndexTruncated] = useState(false);
  useEffect(() => {
    // Reset the candidate list whenever the active worktree changes so
    // a stale entry from the previous project can't leak into the
    // picker. The open popover also closes (the user is now in a
    // different worktree).
    const key = `${projectId}:${worktreeId ?? ""}`;
    if (mentionIndexKeyRef.current === key) return;
    mentionIndexKeyRef.current = key;
    setMentionCandidates([]);
    setMentionIndexTruncated(false);
    setMentionPopoverOpen(false);
    setMentionHighlightIndex(0);
    if (mentionIndexAbortRef.current) {
      mentionIndexAbortRef.current.abort();
    }
  }, [projectId, worktreeId]);
  useEffect(() => {
    if (mentionQuery === null) {
      setMentionPopoverOpen(false);
      return;
    }
    // The picker opens as soon as `@` is typed. The candidate list
    // starts from whatever the index has produced so far; the index
    // fetch effect below kicks off a (cached) load the first time
    // the picker opens for a given worktree, and reuses the cache on
    // subsequent opens. A fast typist never triggers multiple
    // fetches because the index effect is keyed by project+worktree.
    setMentionPopoverOpen(true);
    setMentionHighlightIndex(0);
  }, [mentionQuery, projectId, worktreeId]);
  // Index fetch. Runs once per (project, worktree) — re-runs on
  // project/worktree change, debounced implicitly by React's effect
  // ordering. A fast typist never triggers multiple fetches because
  // the worktree key is stable across keystrokes.
  useEffect(() => {
    if (mentionIndexAbortRef.current) {
      mentionIndexAbortRef.current.abort();
    }
    const controller = new AbortController();
    mentionIndexAbortRef.current = controller;
    setMentionCandidatesLoading(true);
    fetchSourceIndex(projectId, worktreeId)
      .then(({ entries, truncated }) => {
        if (controller.signal.aborted) return;
        setMentionCandidates(
          entries.map((entry) => ({
            relativePath: entry.relativePath,
            type: entry.type,
          }))
        );
        setMentionIndexTruncated(truncated);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        // A failed index fetch (e.g. the worktree is being created)
        // clears the list and leaves the popover open — the user can
        // close it with Esc. The error is silently swallowed; the
        // picker is an exploratory tool and a transient 500 is a
        // recoverable state.
        if (err instanceof Error) {
          setMentionCandidates([]);
        } else {
          setMentionCandidates([]);
        }
        setMentionIndexTruncated(false);
      })
      .finally(() => {
        if (controller.signal.aborted) return;
        setMentionCandidatesLoading(false);
      });
    return () => {
      controller.abort();
    };
  }, [projectId, worktreeId]);
  const filteredMentions = useMemo(() => {
    if (mentionQuery === null) return [];
    const needle = normalizeMentionPath(mentionQuery.token);
    const ranked = mentionCandidates
      .map((candidate) => ({
        candidate,
        score: scoreMentionCandidate(needle, candidate),
      }))
      .filter(
        (entry): entry is { candidate: typeof entry.candidate; score: number } =>
          entry.score !== null,
      )
      .sort((a, b) => b.score - a.score);
    return ranked.slice(0, 50).map((entry) => entry.candidate);
  }, [mentionCandidates, mentionQuery]);
  // Keep the highlight index in range whenever the candidate list
  // changes (matches the slash-command picker's behavior).
  useEffect(() => {
    if (mentionPopoverOpen) {
      setMentionHighlightIndex((current) =>
        Math.min(current, Math.max(filteredMentions.length - 1, 0))
      );
    }
  }, [filteredMentions.length, mentionPopoverOpen]);
  // Scroll the highlighted option into view as the user navigates.
  useEffect(() => {
    if (!mentionPopoverOpen) return;
    highlightedMentionRef.current?.scrollIntoView({ block: "nearest" });
  }, [mentionHighlightIndex, mentionPopoverOpen]);
  /**
   * Add the chosen path to the mention stack and strip the in-progress
   * `@<token>` from the textarea. Adding the same path twice is a
   * no-op (the same chip is already on the stack). The candidate
   * carries the picker-discovered `type` (file or directory) so the
   * backend can resolve the right path kind.
   */
  const addMention = useCallback(
    (candidate: {
      relativePath: string;
      type: "file" | "directory";
    }): string | null => {
      if (mentionQuery === null) return null;
      const { message: newMessage, caret } = removeMentionToken(message, mentionQuery);
      setMessage(newMessage);
      pendingCaretRef.current = caret;
      setActiveMentions((prev) =>
        prev.some((entry) => entry.path === candidate.relativePath)
          ? prev
          : [...prev, { path: candidate.relativePath, type: candidate.type }]
      );
      setMentionPopoverOpen(false);
      textareaRef.current?.focus();
      return newMessage;
    },
    [mentionQuery, message]
  );
  const removeMention = useCallback((index: number) => {
    setActiveMentions((prev) => prev.filter((_, i) => i !== index));
    textareaRef.current?.focus();
  }, []);
  const clearAllMentions = useCallback(() => {
    setActiveMentions([]);
    textareaRef.current?.focus();
  }, []);
  // Selection chip stack (issue #416). `addSelection` is fired by the
  // diff's "Comment" toolbar action and by the floating selection
  // gestures. `removeSelection` is the chip × button. The chips are
  // identity-deduped on `path:ranges` so the same selection clicked
  // twice doesn't stack two identical chips.
  const addSelection = useCallback((selection: SelectionMention) => {
    const token = formatSelectionToken(selection.path, selection.ranges);
    if (!token) return;
    setActiveSelections((prev) => {
      if (
        prev.some(
          (entry) =>
            formatSelectionToken(entry.path, entry.ranges) === token,
        )
      ) {
        return prev;
      }
      return [...prev, selection];
    });
    textareaRef.current?.focus();
  }, []);
  const removeSelection = useCallback((index: number) => {
    setActiveSelections((prev) => prev.filter((_, i) => i !== index));
    textareaRef.current?.focus();
  }, []);
  const clearAllSelections = useCallback(() => {
    setActiveSelections([]);
    textareaRef.current?.focus();
  }, []);

  // Restore the caret after a chip is applied: `addSkillToStack` updates the
  // textarea value, so the cursor must be repositioned once React re-renders.
  useEffect(() => {
    const pos = pendingCaretRef.current;
    if (pos === null || !textareaRef.current) return;
    pendingCaretRef.current = null;
    textareaRef.current.selectionStart = pos;
    textareaRef.current.selectionEnd = pos;
    setCaretPos(pos);
  }, [message]);

  // Submit-after-chip effect: when the user adds a skill via an exact
  // `/<skill>` match (or Shift+Enter), the keyboard handler adds the skill to
  // the stack, sets `pendingSkillSubmit`, and React re-renders. This effect
  // then runs after the render so `activeSkills` and `message` reflect the
  // updated stack, and submits the turn in one keystroke.
  const [pendingSkillSubmit, setPendingSkillSubmit] = useState<
    { text: string } | null
  >(null);
  useEffect(() => {
    if (!pendingSkillSubmit) return;
    const { text } = pendingSkillSubmit;
    // Clear before submitting so a re-render from startAgentStream's
    // state updates doesn't try to submit again. `sendComposerMessage`
    // validates/uploads attachments and clears the composer on success, so
    // the add-and-submit path keeps any selected files (and the full skill
    // stack now reflected in `activeSkills`).
    setPendingSkillSubmit(null);
    if (streamingRef.current) void handleEnqueue(text);
    else void sendComposerMessage(text);
  }, [pendingSkillSubmit]);

  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (
        modelPickerRef.current &&
        !modelPickerRef.current.contains(e.target as Node)
      ) {
        setShowModelPicker(false);
      }
      if (
        reasoningEffortPickerRef.current &&
        !reasoningEffortPickerRef.current.contains(e.target as Node)
      ) {
        setShowReasoningEffortPicker(false);
      }
      if (
        providerPickerRef.current &&
        !providerPickerRef.current.contains(e.target as Node)
      ) {
        setShowProviderPicker(false);
      }
    };
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, []);

  const startAgentStream = async (
    sentMessage: string,
    pendingVisibleMessage = sentMessage,
    modeOverride?: "default" | "plan",
    resumeSessionIdOverride?: string,
    attachmentIds?: string[],
    visibleAttachments?: SessionAttachment[],
    // Replay overrides for queued/steer continuations. When provided, the
    // run uses these params (and explicit skill) instead of the composer's
    // current selection, and skips focus auto-advance — a continuation is
    // not a fresh user send.
    runOverrides?: {
      provider?: string;
      model?: string;
      reasoningEffort?: ReasoningEffort;
      serviceTier?: ServiceTier;
      skillName?: string;
    },
    // File/directory mentions from the `@` picker. Forwarded to the
    // backend on the `mentions` query param (issue #312). The backend
    // is the source of truth for the resolved preview, so what reaches
    // the agent is the deterministic `<mentions>...</mentions>` block
    // — not the original chip list.
    mentions?: FileMention[],
    // Line-range selection chips from a diff-selection gesture
    // (issue #416). Same source-of-truth split as `mentions`: the
    // composer is the chip owner, the backend is the snippet
    // resolver, and the run is the transport that carries them
    // together so the chip stack and the resolved prompt never
    // drift apart.
    selections?: SelectionMention[],
  ) => {
    // For continuations the skill is whatever the queued item carried
    // (possibly none); for fresh sends it's the first skill in the stack — the
    // remaining skills travel as `[/skill: name]` markers inside the message.
    const runSkillName = runOverrides
      ? runOverrides.skillName
      : activeSkills[0]?.name;

    if (streamingRef.current || (!sentMessage.trim() && !runSkillName && !attachmentIds?.length)) {
      return false;
    }
    if (!composerReady) return false;

    // Signal the parent to advance to the next focus item as soon as
    // the user commits to a message. The parent owns the navigation
    // logic and the "stay put if the only pinned item is the one we
    // just sent to" rule (issue #81 follow-up). Continuations
    // (queued replay / emulated steer) never advance focus. For an
    // existing session we can advance immediately; for a send from
    // the new-thread composer (no `sessionId` yet) we defer until the
    // stream attaches and the new session id is known (issue #120).
    if (onFocusAdvanceAfterSend && !runOverrides) {
      if (sessionId) {
        onFocusAdvanceAfterSend(sessionId);
      } else {
        focusAdvanceOnAttachRef.current = true;
      }
    }

    const streamSessionId = resumeSessionIdOverride ?? sessionId;
    streamGenerationRef.current += 1;
    pendingMessageAfterEventIdRef.current = eventsRef.current.at(-1)?.id ?? null;
    pendingSentMessageRef.current = sentMessage;
    streamingRef.current = true;
    setPendingMessage(pendingVisibleMessage);
    setPendingAttachments(visibleAttachments ?? []);
    setStreaming(true);
    setStreamItems([]);
    let detectedSessionId = streamSessionId;
    let runFailed = false;

    const runProvider = runOverrides?.provider ?? selectedProvider;
    const runModel = runOverrides?.model ?? selectedModel;
    const runReasoningEffort =
      runOverrides?.reasoningEffort ?? selectedReasoningEffort;
    const runServiceTier = runOverrides?.serviceTier ?? selectedServiceTier;
    // Track which session this stream belongs to
    sendContextRef.current = { projectId, worktreeId, sessionId: streamSessionId };
    debugSessionIsolation("stream.started", {
      projectId,
      worktreeId,
      sessionId,
      provider: runProvider,
      mode: selectedMode,
    });

    const es = startSession(projectId, sentMessage, {
      resumeSessionId: streamSessionId,
      model: runModel,
      reasoningEffort:
        supportsReasoningEffort(runProvider) ? runReasoningEffort : undefined,
      serviceTier:
        supportsServiceTier(runProvider) && runServiceTier === "fast"
          ? runServiceTier
          : undefined,
      provider: runProvider || undefined,
      mode: "default",
      worktreeId,
      attachmentIds,
      // Continuations (queue replay, emulated steer) accept mentions
      // via the explicit `mentions` argument — the caller snapshots
      // the right state at the point of the action. Fresh sends
      // default to the composer's current mention stack. The
      // backend re-checks every path against the worktree root
      // before reading, so this is a hint, not an authorization.
      mentions: runOverrides ? mentions : mentions ?? activeMentions,
      // Selection chips (issue #416) ride the same path as
      // `mentions`. Continuations (queue replay, emulated steer)
      // accept selections via an explicit `selections` argument —
      // the caller snapshots the chip stack at the point of the
      // action. Fresh sends default to the composer's current
      // selection stack.
      selections: runOverrides
        ? selections
        : selections ?? activeSelections,
      skillName: runSkillName,
    });
    eventSourceRef.current = es;
    setOwnStreamActive(true);

    // Check if the user is still viewing the session this stream belongs to
    const isVisible = () => {
      const streamContext = sendContextRef.current;
      const currentView = currentViewRef.current;
      const visible = isStreamVisible(
        currentView,
        streamContext,
        detectedSessionId,
        pendingAttachedSessionIdRef.current,
      );

      debugSessionIsolation("stream.visibilityCheck", {
        streamContext,
        currentView,
        detectedSessionId,
        visible,
      });

      return visible;
    };

    es.onmessage = (event) => {
      if (eventSourceRef.current !== es) return;
      const data = JSON.parse(event.data) as SessionStreamEvent;
      debugSessionIsolation("stream.message", {
        streamContext: sendContextRef.current,
        currentView: currentViewRef.current,
        detectedSessionId,
        type: data.type,
      });
      if (data.type === "started" || data.type === "stderr") {
        if (data.type === "stderr") {
          const text = normalizeMarkdownText(data.text).trim();
          if (text && isVisible()) {
            setStreamItems((prev) => [...prev, { type: "error", text, at: Date.now() }]);
          }
        }
      } else if (data.type === "anita_event") {
        const adaEvent = data.event;
        if (adaEvent.type === "run.started") {
          nativeSteerStateRef.current = "active";
          detectedSessionId = adaEvent.sessionId;
          // A run can report its id after the user has opened another
          // thread in this worktree. Keep it running in the background;
          // only the originating view may claim its transcript.
          if (isVisible()) attachToSession(adaEvent.sessionId);
        } else if (adaEvent.type === "assistant.text") {
          if (adaEvent.text && isVisible()) {
            setStreamItems((prev) => [
              ...prev,
              { type: "assistant", text: adaEvent.text, at: Date.now() },
            ]);
          }
        } else if (adaEvent.type === "assistant.reasoning") {
          if (adaEvent.text && isVisible()) {
            setStreamItems((prev) => [
              ...prev,
              { type: "reasoning", text: adaEvent.text, at: Date.now() },
            ]);
          }
        } else if (adaEvent.type === "tool.call") {
          if (isVisible()) {
            setStreamItems((prev) => [
              ...prev,
              { type: "tool_call", name: adaEvent.name, input: adaEvent.input, at: Date.now() },
            ]);
          }
        } else if (adaEvent.type === "tool.result") {
          if (isVisible()) {
            const content = normalizeToolResultContent(adaEvent.content);
            setStreamItems((prev) => [
              ...prev,
              {
                type: "tool_result",
                name: adaEvent.name,
                content,
                isError: adaEvent.isError,
                at: Date.now(),
              },
            ]);
          }
        } else if (adaEvent.type === "plan.updated") {
          if (isVisible()) {
            setStreamItems((prev) => [
              ...prev,
              {
                type: "plan_updated",
                explanation: adaEvent.explanation,
                plan: adaEvent.plan,
                at: Date.now(),
              },
            ]);
          }
        } else if (adaEvent.type === "plan.delta") {
          if (isVisible()) {
            setStreamItems((prev) => {
              const lastItem = prev[prev.length - 1];
              if (
                lastItem?.type === "plan_delta" &&
                lastItem.id === adaEvent.id
              ) {
                return [
                  ...prev.slice(0, -1),
                  {
                    type: "plan_delta",
                    id: adaEvent.id,
                    delta: `${lastItem.delta}${adaEvent.delta}`,
                    at: lastItem.at,
                  },
                ];
              }

              return [
                ...prev,
                {
                  type: "plan_delta",
                  id: adaEvent.id,
                  delta: adaEvent.delta,
                  at: Date.now(),
                },
              ];
            });
          }
        } else if (adaEvent.type === "user.input_requested") {
          setUserInputDraft({});
          if (isVisible()) {
            setStreamItems((prev) => [
              ...prev,
              {
                type: "user_input_requested",
                id: adaEvent.id,
                questions: adaEvent.questions,
                at: Date.now(),
              },
            ]);
          }
        } else if (adaEvent.type === "tool.approval_requested") {
          if (isVisible()) {
            setStreamItems((prev) => [
              ...prev,
              {
                type: "tool_approval_requested",
                id: adaEvent.id,
                toolName: adaEvent.toolName,
                input: adaEvent.input,
                at: Date.now(),
              },
            ]);
          }
        } else if (adaEvent.type === "tool.approval_resolved") {
          // A pending approval settled without the user answering (the run was
          // cancelled, the approval errored, or the parent closed stdin). Drop
          // the live request card and leave a settled marker carrying the
          // reason so it isn't mistaken for a user decision. (User decisions
          // never reach here — they're persisted by /tool-approval and the
          // card is removed in handleToolApproval.)
          if (isVisible()) {
            setStreamItems((prev) => [
              ...prev.filter(
                (item) =>
                  item.type !== "tool_approval_requested" || item.id !== adaEvent.id
              ),
              {
                type: "tool_approval_response",
                requestId: adaEvent.id,
                decision: adaEvent.approved ? "allow_once" : "deny",
                reason: adaEvent.reason,
                at: Date.now(),
              },
            ]);
          }
        } else if (adaEvent.type === "thread.status") {
          // Thread status changes are useful internally, but they're noisy in
          // the visible transcript when there's no actionable information.
        } else if (adaEvent.type === "run.idle") {
          // In-memory liveness ping (issue #386). Surface a single
          // "still running" indicator that lives at the tail of the
          // stream-items list while the agent is alive-but-idle
          // during a long synchronous tool call (e.g.
          // `gh pr checks --watch` waiting on CI). We replace any
          // previous ping so the list does not grow unbounded; the
          // indicator picks up the latest timestamp so the user sees
          // that the agent is still alive. Not persisted, so reloads
          // never see past pings.
          if (isVisible()) {
            setStreamItems((prev) => [
              ...prev.filter((item) => item.type !== "run_idle"),
              {
                type: "run_idle",
                timestamp: adaEvent.timestamp,
                at: Date.now(),
              },
            ]);
          }
        } else if (adaEvent.type === "run.cancelled") {
          // Clean cancellation (Anita SIGINT path). Surface a soft
          // indicator carrying the orchestrator-supplied reason, but
          // do NOT set runFailed: the run is expected to exit with
          // code 130, and the synthetic "Anita process exited with
          // code 130" banner has already been suppressed server-side.
          if (isVisible()) {
            setStreamItems((prev) => [
              ...prev,
              {
                type: "run_cancelled",
                reason: adaEvent.reason,
                at: Date.now(),
              },
            ]);
          }
        } else if (adaEvent.type === "run.failed") {
          nativeSteerStateRef.current = "terminal";
          runFailed = true;
          if (isVisible()) {
            setStreamItems((prev) => [
              ...prev,
              { type: "error", text: adaEvent.error, at: Date.now() },
            ]);
          }
        } else if (adaEvent.type === "run.completed") {
          nativeSteerStateRef.current = "terminal";
          if (adaEvent.sessionId) detectedSessionId = adaEvent.sessionId;
          if ((adaEvent.status === "max_iterations" || adaEvent.stopReason === "max_turns") && isVisible()) {
            setStreamItems((prev) => [
              ...prev,
              {
                type: "error",
                text: getRunStatusText(adaEvent.stopReason, adaEvent.status),
                at: Date.now(),
              },
            ]);
          }
        }
      } else if (data.type === "done") {
        debugSessionIsolation("stream.done", {
          detectedSessionId,
          streamContext: sendContextRef.current,
          currentView: currentViewRef.current,
          exitCode: data.exitCode,
        });
        es.close();
        eventSourceRef.current = null;
        setOwnStreamActive(false);
        const wasVisible = isVisible();
        sendContextRef.current = null;
        const completedSessionId = detectedSessionId;

        // Emulated steer (Claude/Anita): the active run was stopped so we
        // could steer. Resume immediately with the steer text only,
        // skipping the normal completion + auto-advance path.
        if (
          steerInProgressRef.current &&
          pendingSteerRef.current &&
          pendingSteerRef.current.sessionId === completedSessionId &&
          completedSessionId
        ) {
          const pendingSteer = pendingSteerRef.current;
          const steerText = pendingSteer.text;
          pendingSteerRef.current = null;
          steerInProgressRef.current = false;
          setSteerInProgress(false);
          streamingRef.current = false;
          void startAgentStream(
            steerText,
            steerText,
            undefined,
            completedSessionId,
            undefined,
            undefined,
            { skillName: undefined },
            // Chips snapshotted in `handleSteer` (issues #312, #416).
            pendingSteer.mentions,
            pendingSteer.selections
          );
          return;
        }

        if (wasVisible) {
          streamingRef.current = false;
          setActiveStreamSessionId(completedSessionId || null);
          if (completedSessionId) {
            const completedGeneration = streamGenerationRef.current;
            fetchEvents(projectId, completedSessionId, worktreeId)
              .then((evts) => {
                if (completedGeneration !== streamGenerationRef.current) return;
                commitEvents(completedSessionId, evts);
                setPendingMessage((current) =>
                  pendingMessageAfterRefresh(
                    current, evts, pendingMessageAfterEventIdRef.current, pendingSentMessageRef.current
                  )
                );
                if (
                  pendingMessageAfterRefresh(
                    pendingVisibleMessage,
                    evts,
                    pendingMessageAfterEventIdRef.current,
                    pendingSentMessageRef.current
                  ) === null
                ) {
                  setPendingAttachments([]);
                }
                // Once the persisted transcript is loaded it covers the whole
                // run — including cancelled/failed runs, which #166 now
                // persists. Clearing the live items only on a clean exit left
                // both lists rendering on cancel/failure, duplicating every
                // paragraph. Drop the live items that the transcript now
                // mirrors, but keep terminal status banners (`error`,
                // `run_cancelled`): the server never persists run.failed /
                // run.cancelled events, so these are the only record of the
                // cancel/failure reason.
                if (evts.length > 0) {
                  setStreamItems((prev) => hideReplayedCodexSteers(
                    prev.filter(
                      (item) =>
                        // Keep only the terminal-status banners
                        // (issue #386, codex review P2). Every
                        // other item — including the `run_idle`
                        // liveness ping — is mirrored by the
                        // persisted transcript that just landed;
                        // leaving it in `streamItems` would render
                        // a "still running" indicator indefinitely
                        // because stream items render even after
                        // `streaming` flips false.
                        item.type === "error" ||
                        item.type === "run_cancelled" ||
                        // The steer write can finish after this snapshot.
                        (item.type === "user_message" && item.eventId)
                    ),
                    evts,
                  ));
                }
              })
              .catch(() => {});
          } else {
            // A run that never attached has no transcript to replace the draft.
            setPendingMessage(null);
            setPendingAttachments([]);
          }
          // The server drains the queue (one-at-a-time, on clean completion).
          // When items remain, stay in the streaming state so the runtime
          // poller picks up the next server-driven run without a flicker;
          // otherwise end the run here. Refresh the list either way.
          void refreshQueue();
          const cleanCompletion = !runFailed && (data.exitCode ?? 1) === 0;
          if (cleanCompletion && queueRef.current.length > 0) {
            setStreaming(true);
          } else {
            setStreaming(false);
          }
        } else {
          // Stream completed while user was viewing another session
          if (completedSessionId && onBackgroundComplete) {
            onBackgroundComplete(completedSessionId);
          }
        }
      } else if (data.type === "error") {
        const text = normalizeMarkdownText(data.text).trim();
        debugSessionIsolation("stream.error", {
          text,
          detectedSessionId,
          streamContext: sendContextRef.current,
          currentView: currentViewRef.current,
        });
        es.close();
        eventSourceRef.current = null;
        setOwnStreamActive(false);
        const wasVisible = isVisible();
        sendContextRef.current = null;
        // Stream failed before attaching — drop the pending focus advance
        // so it can't fire against an unrelated later attach (issue #120).
        focusAdvanceOnAttachRef.current = false;
        if (wasVisible) {
          setStreamItems((prev) => [...prev, { type: "error", text, at: Date.now() }]);
          streamingRef.current = false;
          setStreaming(false);
          setPendingMessage(null);
          setPendingAttachments([]);
        }
      }
    };

    es.onerror = () => {
      if (eventSourceRef.current !== es) return;
      const wasVisible = isVisible();
      debugSessionIsolation("stream.transportError", {
        detectedSessionId,
        streamContext: sendContextRef.current,
        currentView: currentViewRef.current,
        wasVisible,
      });
      es.close();
      eventSourceRef.current = null;
      sendContextRef.current = null;
      // Stream failed before attaching — drop the pending focus advance
      // so it can't fire against an unrelated later attach (issue #120).
      focusAdvanceOnAttachRef.current = false;
      if (wasVisible) {
        streamingRef.current = false;
        setStreaming(false);
        setPendingMessage(null);
        setPendingAttachments([]);
      }
    };

    return true;
  };

  useEffect(() => {
    if (!queuedStreamStart || streaming || !composerReady) return;
    const queued = queuedStreamStart;
    setQueuedStreamStart(null);
    if (queued.resumeSessionId !== (sessionId ?? activeStreamSessionId)) return;
    void (async () => {
      const started = await startAgentStream(
        queued.message,
        queued.pendingVisibleMessage,
        queued.modeOverride,
        queued.resumeSessionId
      );
      if (!started) {
        setStreamItems((prev) => [
          ...prev,
          {
            type: "error",
            text: "Could not resume the agent. Please retry your answer.",
            at: Date.now(),
          },
        ]);
      }
    })();
  }, [queuedStreamStart, streaming, composerReady, sessionId, activeStreamSessionId]);

  /** Validate composer attachments against provider/model capabilities. */
  const validateComposerAttachments = (): boolean => {
    if (composerAttachments.length === 0) return true;
    if (!providerSupportsAttachments) {
      setAttachmentError(
        `Attachments are not supported by the ${selectedProvider} provider`
      );
      return false;
    }
    if (!modelSupportsAttachments) {
      setAttachmentError(
        `The selected model does not support attachments${
          selectedModelEntry ? ` (${selectedModelEntry.name})` : ""
        }`
      );
      return false;
    }
    if (
      composerAttachments.some((attachment) =>
        isImageMimeType(getFileMimeType(attachment.file))
      ) &&
      !modelSupportsImages
    ) {
      setAttachmentError("The selected model does not support image attachments");
      return false;
    }
    if (
      composerAttachments.some((attachment) =>
        isFileMimeType(getFileMimeType(attachment.file))
      ) &&
      !modelSupportsFiles
    ) {
      setAttachmentError("The selected model does not support file attachments");
      return false;
    }
    return true;
  };

  /** Reset the composer (text, skill chip, attachments) after a submit. */
  const clearComposer = () => {
    composerAttachments.forEach((attachment) => {
      if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
    });
    setComposerAttachments([]);
    setMessage("");
    setActiveSkills([]);
    setActiveMentions([]);
    // Drop the selection chip stack at send time too (issue #416).
    // The source-of-truth selection in the rendered diff is NOT
    // touched — the user can re-use the same gesture across
    // multiple messages without re-clicking the lines. The
    // composer-side chip is consumed by the send.
    setActiveSelections([]);
    setSkillPopoverOpen(false);
    setMentionPopoverOpen(false);
    clearComposerDraft(composerDraftKey);
  };

  // Validate + upload composer attachments, then start the turn with the
  // current composer text and active-skill stack, clearing the composer on a
  // successful start. Shared by the Send button and the picker's
  // add-and-submit path so attachment handling can't drift between them.
  // `textOverride` lets the picker path submit the text it just stripped the
  // `/<token>` from without depending on `message` state timing.
  const sendComposerMessage = async (textOverride?: string): Promise<void> => {
    if (activeWorktree?.presence === "removed" || activeWorktree?.presence === "missing") return;
    // Runtime polling can lag a verification turn. Opening an EventSource
    // isn't acceptance: a competing start can still reject it with 409.
    if (isCoordinator) return handleEnqueue(textOverride);
    const baseText = textOverride ?? message;
    if (!composerReady || (!baseText.trim() && !hasComposerContext)) return;
    if (!validateComposerAttachments()) return;
    const rawText = baseText.trim() || (activeSkills.length === 0 ? "Please use the attached files as context." : "");
    const skillNames = activeSkills.map((s) => s.name);
    // `agentMessage` carries the trailing skills as markers (the first rides
    // through `skillName`); `visibleMessage` mirrors the full marker chain for
    // the local transcript, matching what the server persists.
    const agentMessage = buildSkillAgentText(skillNames, rawText);
    const visibleMessage = buildSkillHistoryText(skillNames, rawText);
    // Snapshot the mention stack at send time: `activeMentions` is reset by
    // `clearComposer` on the success path, so the snapshot has to be taken
    // before the async `uploadSessionAttachments` call resolves.
    const mentions = activeMentions.slice();
    // Same snapshot for the selection chip stack (issue #416):
    // `activeSelections` is reset by `clearComposer` too, so the
    // snapshot has to be taken at the same point.
    const selections = activeSelections.slice();
    setAttachmentError(null);
    try {
      const uploadedAttachments = await uploadComposerAttachments();
      if (composerScopeRef.current !== catalog.scope) return;
      if (
        await startAgentStream(
          agentMessage,
          visibleMessage,
          undefined,
          undefined,
          uploadedAttachments.map((attachment) => attachment.id),
          uploadedAttachments,
          undefined,
          mentions,
          selections,
        )
      ) {
        stoppedPromptRef.current = { generation: streamGenerationRef.current, text: baseText };
        clearComposer();
        // The user's first turn just left the composer (issue
        // #364 + #381 P2). The server clears `unstarted` on the
        // session file at `run.started`; mirror that locally so
        // the provider/model/mode pickers lock immediately
        // instead of waiting for a refetch or navigation. New
        // branches created later will set this back to `true`
        // when their session loads.
        setUnstarted(false);
      }
    } catch (error) {
      setAttachmentError(error instanceof Error ? error.message : "Failed to upload attachments");
      streamingRef.current = false;
      setStreaming(false);
      setPendingMessage(null);
      setPendingAttachments([]);
    }
  };

  const handleSend = (e: React.FormEvent) => {
    e.preventDefault();
    void sendComposerMessage();
  };

  // Enqueue the current composer contents to run after the active turn
  // completes (the default action for Enter while streaming). Requires a
  // known session to attach to.
  const handleEnqueue = async (text = message) => {
    if (activeWorktree?.presence === "removed" || activeWorktree?.presence === "missing") return;
    if ((!text.trim() && !hasComposerContext) || !composerReady) return;
    const targetSessionId = sessionId ?? activeStreamSessionId;
    if (!targetSessionId || enqueueInFlight.current) return;
    if (!validateComposerAttachments()) return;
    enqueueInFlight.current = true;
    const id = isCoordinator ? (submissionId.current ??= makeClientId("send")) : undefined;
    if (id) saveComposerDraft(composerDraftKey, { text, skills: activeSkills, submissionId: id });
    setAttachmentError(null);
    const rawText = text.trim() || (activeSkills.length === 0 ? "Please use the attached files as context." : "");
    const skillNames = activeSkills.map((s) => s.name);
    const agentMessage = buildSkillAgentText(skillNames, rawText);
    const visibleMessage = buildSkillHistoryText(skillNames, rawText);
    const optimisticTurn = id && !streaming && !pendingTurn ? {
      id, sessionId: targetSessionId, timestamp: new Date().toISOString(),
      type: "user_message", data: { text: visibleMessage, submissionId: id },
    } : undefined;
    if (optimisticTurn) setOptimistic({ scope: catalog.scope, event: optimisticTurn });
    try {
      const uploadedAttachments = await uploadComposerAttachments();
      if (composerScopeRef.current !== catalog.scope) return;
      if (optimisticTurn && uploadedAttachments.length) {
        setOptimistic({ scope: catalog.scope, event: {
          ...optimisticTurn, data: { ...optimisticTurn.data, attachments: uploadedAttachments },
        } });
      }
      const mentions = activeMentions.slice();
      const selections = activeSelections.slice();
      const input: QueuedMessageInput = {
        submissionId: id,
        text: agentMessage,
        visibleText: visibleMessage,
        origin: "user",
        provider: selectedProvider,
        model: selectedModel,
        reasoningEffort: providerSupportsReasoningEffort
          ? selectedReasoningEffort
          : undefined,
        serviceTier:
          providerSupportsServiceTier && selectedServiceTier === "fast"
            ? "fast"
            : undefined,
        mode: "default",
        attachmentIds: uploadedAttachments.map((attachment) => attachment.id),
        skillName: activeSkills[0]?.name,
        mentions,
        // Selection chips (issue #416) ride the same queue
        // snapshot as `mentions` — the orchestrator carries them
        // through to the next turn so the resumed run still
        // includes the chips the user added before pressing
        // Enter to enqueue.
        selections,
      };
      const receipt = await enqueueSessionMessage(projectId, targetSessionId, input);
      if (composerScopeRef.current !== catalog.scope) return;
      queueRevision.current += 1;
      const queued = receipt.message ?? receipt.existing;
      if (optimisticTurn && receipt.waiting) setOptimistic(undefined);
      if (queued) {
        setQueue((prev) => prev.some((item) => item.id === queued.id) ? prev : [...prev, queued]);
      } else {
        void refreshQueue();
      }
      if (id) coordinatorPrompts.remember(id, text, { projectId, worktreeId, sessionId: targetSessionId });
      // Never erase edits made while awaiting the durable receipt.
      if (latestComposer.current === composerSnapshot) clearComposer();
      if (isCoordinator) {
        // Even a short run that starts and ends between runtime polls
        // needs a transcript refresh. Invalidate any pre-acceptance poll.
        streamGenerationRef.current += 1;
        setStreaming(true);
        setUnstarted(false);
        if (!streaming) onFocusAdvanceAfterSend?.(targetSessionId);
      }
    } catch (error) {
      if (composerScopeRef.current !== catalog.scope) return;
      if (optimisticTurn) setOptimistic(undefined);
      setAttachmentError(
        error instanceof Error ? error.message : "Failed to enqueue message"
      );
    } finally {
      enqueueInFlight.current = false;
    }
  };

  // Remove an enqueued message from the queue (the only queue management
  // action in v1).
  const handleRemoveQueued = async (messageId: string) => {
    const targetSessionId = activeStreamSessionId ?? sessionId;
    if (!targetSessionId) return;
    setQueue((prev) => prev.filter((m) => m.id !== messageId));
    try {
      await removeSessionQueuedMessage(projectId, targetSessionId, messageId);
    } catch {
      // Re-sync from the server if the optimistic removal failed.
      void refreshQueue();
    }
  };

  const handleStop = async () => {
    const targetSessionId = activeStreamSessionId ?? sessionId;
    if (!targetSessionId) return;
    try {
      const prompt = stoppedPromptRef.current;
      // SSE completion may clear the live context before the HTTP response.
      const stopContext = targetMatchesStreamContext(sendContextRef.current, {
        projectId, worktreeId, sessionId: targetSessionId,
      }) ? sendContextRef.current : null;
      const generation = streamGenerationRef.current;
      const stopped = await stopSession(projectId, targetSessionId, worktreeId);
      if (isCoordinator) {
        const text = coordinatorPrompts.restore(stopped.submissionId, generation,
          streamGenerationRef.current, currentViewRef.current, composerHasDraftRef.current);
        if (text !== null) setMessage((draft) => draft || text);
        return;
      }
      const restoredText = getStoppedPromptText(
        prompt,
        streamGenerationRef.current,
        stopContext,
        currentViewRef.current,
        composerHasDraftRef.current,
      );
      if (stoppedPromptRef.current === prompt) {
        stoppedPromptRef.current = null;
        if (restoredText !== null) setMessage((draft) => draft || restoredText);
      }
    } catch (err) {
      setStreamItems((prev) => [
        ...prev,
        { type: "error", text: err instanceof Error ? err.message : "Failed to stop session", at: Date.now() },
      ]);
    }
  };

  // Branch this conversation into a brand-new session whose transcript
  // is seeded from the source (issue #382). The server responds
  // synchronously without spawning an agent — the user lands on the
  // new session's empty composer and picks the agent / model / mode
  // there (the composer pickers are unlocked because the new session
  // has no turns yet). We navigate
  // via `onSessionCreated` so App.tsx's existing session-switch path
  // (worktree-aware, sidebar-refreshing) handles the rest. A
  // per-session busy flag prevents double-clicks during the network
  // round-trip.
  const [branchingSessionId, setBranchingSessionId] = useState<
    string | null
  >(null);
  // `upToEventId` is the id of the assistant event whose icon was
  // clicked: the branch then ends at that response instead of running
  // to the end of the conversation. The live stream has no persisted
  // event ids yet, so branching from it passes nothing and copies the
  // whole transcript — which is the same thing, since the stream *is*
  // the end of the conversation.
  const handleBranchCurrent = useCallback(async (upToEventId?: string) => {
    if (activeWorktree?.presence === "removed" || activeWorktree?.presence === "missing") return;
    const targetSessionId = activeStreamSessionId ?? sessionId;
    if (!targetSessionId) return;
    if (branchingSessionId === targetSessionId) return;
    setBranchingSessionId(targetSessionId);
    try {
      const { sessionId: newSessionId } = await branchSession(
        projectId,
        targetSessionId,
        // The route pre-creates the session file + events and
        // returns synchronously. The user types the first real turn
        // on the new session via the composer.
        { worktreeId, ...(upToEventId ? { upToEventId } : {}) }
      );
      onSessionCreated(newSessionId);
    } catch (err) {
      setStreamItems((prev) => [
        ...prev,
        {
          type: "error",
          text:
            err instanceof Error
              ? `Failed to branch session: ${err.message}`
              : "Failed to branch session",
          at: Date.now(),
        },
      ]);
    } finally {
      setBranchingSessionId(null);
    }
  }, [
    activeStreamSessionId,
    sessionId,
    projectId,
    worktreeId,
    onSessionCreated,
    branchingSessionId,
    activeWorktree?.presence,
  ]);

  const handleContinueOnMain = async () => {
    if (!sessionId || continuingOnMain) return;
    setContinuingOnMain(true);
    try {
      const main = (await fetchWorktrees(projectId)).find((worktree) => worktree.isMain);
      if (!main || main.presence === "missing") throw new Error("Main worktree is unavailable");
      const { sessionId: newSessionId } = await branchSession(projectId, sessionId, {
        worktreeId: main.id,
        title: `Continuation of ${sessionTitle || "conversation"}`,
        linkAsChild: true,
      });
      onOpenConversation?.({ projectId, worktreeId: main.id, sessionId: newSessionId });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to continue on main");
    } finally {
      setContinuingOnMain(false);
    }
  };

  // Steer the running turn (Cmd/Ctrl+Enter while streaming). Uses the composer
  // text, or the first user-typed queued message when the composer is empty
  // ("promote queued to steer"). Codex steers natively; Claude/Anita stop the
  // run and resume with the steer text via the stream's `done` handler.
  const steerableQueuedMessage = visibleQueue.find((item) =>
    Boolean(parseSkillMarkers(item.text).text.trim())
  );
  const handleSteer = async () => {
    if (!composerReady) return;
    const targetSessionId = activeStreamSessionId ?? sessionId;
    if (!targetSessionId) return;
    if (steerInProgressRef.current) return;

    let steerText = message.trim();
    let promotedId: string | null = null;
    if (!steerText) {
      if (hasComposerContext || !steerableQueuedMessage) return;
      steerText = steerableQueuedMessage.text;
      promotedId = steerableQueuedMessage.id;
    }

    if (promotedId && !providerUsesNativeSteering) {
      try {
        await removeSessionQueuedMessage(projectId, targetSessionId, promotedId);
        setQueue((prev) => prev.filter((m) => m.id !== promotedId));
      } catch {
        // Fall through and still steer with the promoted text.
      }
    }

    if (providerUsesNativeSteering) {
      try {
        // Once the terminal event is visible, use the ordinary durable queue
        // directly. The route independently performs the same fallback for
        // requests already racing the event.
        if (shouldEnqueueCodexSteer(nativeSteerStateRef.current)) {
          await handleEnqueue();
          return;
        }
        const result = await steerSession(
          projectId,
          targetSessionId,
          steerText,
          worktreeId,
          promotedId ?? undefined
        );
        const currentView = currentViewRef.current;
        if (
          currentView.projectId !== projectId ||
          currentView.worktreeId !== worktreeId ||
          (currentView.sessionId ?? pendingAttachedSessionIdRef.current) !== targetSessionId
        ) return;
        if (promotedId && result.disposition === "steered") {
          setQueue((prev) => prev.filter((item) => item.id !== promotedId));
        } else if (result.disposition === "queued") {
          if (!promotedId && result.message) {
            setQueue((prev) => [...prev, result.message!]);
          }
          if (!promotedId) {
            setMessage("");
            clearComposerDraft(composerDraftKey);
          }
          return;
        }
        setMessage("");
        clearComposerDraft(composerDraftKey);
        setStreamItems((prev) => [
          ...prev,
          { type: "user_message", text: steerText, eventId: result.eventId, at: Date.now() },
        ]);
      } catch (err) {
        setStreamItems((prev) => [
          ...prev,
          { type: "error", text: err instanceof Error ? err.message : "Failed to steer session", at: Date.now() },
        ]);
      }
      return;
    }

    // Snapshot the composer chips now: they ride on the resumed run and
    // leave the composer, same as a normal send. A steer that promoted a
    // queued message (empty composer) carries no composer chips.
    const steerMentions = promotedId ? [] : activeMentions.slice();
    const steerSelections = promotedId ? [] : activeSelections.slice();
    if (!promotedId) {
      setActiveMentions([]);
      setActiveSelections([]);
    }
    setMessage("");
    clearComposerDraft(composerDraftKey);
    setStreamItems((prev) => [
      ...prev,
      { type: "user_message", text: steerText, at: Date.now() },
    ]);

    // Emulated steer (Claude/Anita): stop the current run; the stream's
    // `done` handler resumes with the steer text once the process exits.
    // The composer stays disabled until the resumed run starts so a second
    // steer can't race the stop+resume.
    steerInProgressRef.current = true;
    setSteerInProgress(true);
    const stopRequest = stopSession(projectId, targetSessionId, worktreeId).then(() => undefined);
    pendingSteerRef.current = {
      projectId,
      sessionId: targetSessionId,
      text: steerText,
      mentions: steerMentions,
      selections: steerSelections,
      options: {
        resumeSessionId: targetSessionId,
        provider: selectedProvider,
        model: selectedModel,
        reasoningEffort: providerSupportsReasoningEffort ? selectedReasoningEffort : undefined,
        serviceTier: providerSupportsServiceTier && selectedServiceTier === "fast" ? "fast" : undefined,
        mode: "default",
        worktreeId,
        mentions: steerMentions,
        selections: steerSelections,
      },
      stopRequest,
    };
    try {
      await stopRequest;
    } catch (err) {
      if (pendingSteerRef.current?.sessionId === targetSessionId) {
        steerInProgressRef.current = false;
        setSteerInProgress(false);
        pendingSteerRef.current = null;
        if (currentViewRef.current.sessionId === targetSessionId) {
          setStreamItems((prev) => [
            ...prev,
            { type: "error", text: err instanceof Error ? err.message : "Failed to steer session", at: Date.now() },
          ]);
        }
      }
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && e.shiftKey) return;
    if (skillPopoverOpen && filteredSkills.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSkillHighlightIndex((current) =>
          (current + 1) % filteredSkills.length
        );
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSkillHighlightIndex((current) =>
          (current - 1 + filteredSkills.length) % filteredSkills.length
        );
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        const choice = filteredSkills[skillHighlightIndex];
        // Already-active skills are a no-op (the picker shows them disabled).
        // Plain Tab adds and keeps typing; Shift+Tab adds and submits.
        if (!choice || isSkillActive(choice)) return;
        const newMessage = addSkillToStack(choice);
        if (e.shiftKey && newMessage !== null) {
          setPendingSkillSubmit({ text: newMessage });
        }
        return;
      }
      if (e.key === "Enter" && skillQuery !== null) {
        e.preventDefault();
        const choice = filteredSkills[skillHighlightIndex];
        if (!choice || isSkillActive(choice)) return;
        // Enter adds the highlighted skill to the stack. It also submits the
        // turn in the same keystroke when the typed `/<token>` is an exact
        // (case-insensitive) match for a known skill — the documented
        // `/skill text` flow. Partial matches
        // only add the chip, so the user can keep typing (e.g. to stack a
        // second skill) and submit on a follow-up Enter.
        const exactMatch = filteredSkills.some(
          (entry) =>
            entry.name.toLowerCase() === skillQuery.token.toLowerCase()
        );
        // Add the chip immediately so the bubble picks up the marker chain on
        // render, and queue the submit for the post-render effect (see
        // `pendingSkillSubmit`) once `activeSkills` reflects the new skill.
        const newMessage = addSkillToStack(choice);
        if (exactMatch && newMessage !== null) {
          setPendingSkillSubmit({ text: newMessage });
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setSkillPopoverOpen(false);
        return;
      }
      return;
    }
    if (mentionPopoverOpen && filteredMentions.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMentionHighlightIndex((current) =>
          (current + 1) % filteredMentions.length
        );
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMentionHighlightIndex((current) =>
          (current - 1 + filteredMentions.length) % filteredMentions.length
        );
        return;
      }
      if (e.key === "Tab" || e.key === "Enter") {
        e.preventDefault();
        const choice = filteredMentions[mentionHighlightIndex];
        if (!choice || isMentionActive(choice)) return;
        // Tab always adds and keeps typing; Enter only submits when the
        // typed token is an exact path match (mirrors the skill picker
        // behavior). Shift+Tab adds and submits. The
        // submit-after-chip effect is shared with the skill picker so a
        // mention+submit keystroke goes through the same path.
        const newMessage = addMention(choice);
        if (newMessage !== null && e.key === "Enter") {
          setPendingSkillSubmit({ text: newMessage });
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMentionPopoverOpen(false);
        return;
      }
      return;
    }
    // On touch devices the Return key always inserts a newline; submitting
    // is done via the Send button. Fall through to the textarea default.
    if (IS_TOUCH_DEVICE && e.key === "Enter" && !(e.metaKey || e.ctrlKey)) {
      return;
    }
    // Unified keymap (issue #113). Shift+Enter always inserts a newline.
    // Cmd/Ctrl+Enter steers the running turn (using the composer text, or
    // the first user-typed queued message when empty). Plain Enter enqueues while a
    // run is streaming and sends when idle.
    if (steerInProgress) {
      // Composer is locked during a stop->resume steer transition.
      if (e.key === "Enter") e.preventDefault();
      return;
    }
    const isSteerChord =
      e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.shiftKey;
    if (streaming) {
      if (isSteerChord) {
        e.preventDefault();
        void handleSteer();
        return;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        void handleEnqueue();
        return;
      }
      // Shift+Enter falls through to the default newline behavior.
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend(e);
    }
  };

  const copyEventData = useCallback((event: AgentEvent) => {
    navigator.clipboard.writeText(JSON.stringify(event.data, null, 2));
    setCopiedId(event.id);
    setTimeout(() => setCopiedId(null), 2000);
  }, []);

  /** Copy a live-stream assistant paragraph. Stream items have no
   *  AgentEvent behind them yet, so the render key doubles as the
   *  copied-state id and the raw markdown is what lands on the
   *  clipboard (the persisted path copies the event JSON instead). */
  const copyStreamText = useCallback((key: string, text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedId(key);
    setTimeout(() => setCopiedId(null), 2000);
  }, []);

  // Confirm prompt shown when navigating away from the Files tab
  // (or opening a different file) while the SourceEditor has
  // unsaved edits. Returns true when it's safe to proceed. We
  // keep the message in a `useMemo` so all the call sites agree
  // on the wording. The native `window.confirm` is intentional —
  // it's a blocking prompt that doesn't require a dialog
  // component, matches what the rest of the app uses for
  // destructive actions (e.g. deleting a worktree), and lets us
  // sidestep the focus-stealing problems of a custom modal in
  // an Electron app.
  const leaveFilesWarning = useMemo(
    () =>
      "You have unsaved changes in this file. Discard them and continue?",
    []
  );
  const confirmLeaveFilesIfDirty = useCallback((): boolean => {
    if (!sourceEditorDirty) return true;
    return window.confirm(leaveFilesWarning);
  }, [sourceEditorDirty, leaveFilesWarning]);

  const openSourcePath = useCallback((path: string, line?: number, errorLabel = path) => {
    fetchSourceFile(projectId, path, worktreeId)
      .then((file) => {
        const lineCount = file.content.split("\n").length;
        const selectedLine =
          typeof line === "number"
            ? Math.min(Math.max(line, 1), lineCount)
            : undefined;
        sourceNavigationIdRef.current += 1;
        setSourcePreview({ file, line: selectedLine, navigationId: sourceNavigationIdRef.current });
        setTerminalOpen(true);
        setRightTab("files");
        // `mobilePanel` is a mobile-only concept: on phones it picks
        // the full-screen panel. On desktop, the right panel is a
        // side pane whose open/closed state is owned by
        // `terminalOpen` and whose tab is owned by `rightTab`.
        // Writing `setMobilePanel("files")` on desktop used to flip
        // `mobilePanel` away from "agent", which silently hid the
        // resize handle and made the side-panel toggle button a
        // no-op (the right panel stayed mounted via the
        // `mobilePanel === "files"` branch of the render guard).
        //
        // The viewport read here must use the ref, not the captured
        // closure value: the file fetch is async, and the user can
        // resize or rotate the window between the request start and
        // the resolution. The captured `isDesktopViewport` would
        // then be stale, and on a desktop→mobile transition the
        // `setMobilePanel("files")` would be skipped — leaving the
        // right panel mounted (via `terminalOpen=true`) but with the
        // `mobilePanel === "agent"` container class hidden, so the
        // successfully loaded file would never become visible.
        if (!isDesktopViewportRef.current) {
          setMobilePanel("files");
        }
        // Promote `path` to the head of the recent list so the fuzzy
        // file finder can surface it before the user types anything
        // (issue #313). We dedupe against the existing list and cap
        // at MAX_RECENT_FILES so the list doesn't grow unbounded.
        setRecentFilePaths((current) => {
          const filtered = current.filter((entry) => entry !== path);
          return [path, ...filtered].slice(0, MAX_RECENT_FILES);
        });
      })
      .catch((err) => {
        toast.error(err instanceof Error ? err.message : `Could not open ${errorLabel}`);
      });
  }, [projectId, worktreeId]);

  // Open a different source file. Gates on the dirty-check so the
  // user gets a chance to save first. The agent still keeps
  // `sourcePreview` as its source of truth — we only need to
  // route the call through here so the unsaved-edits prompt
  // actually runs.
  const requestOpenSourcePath = useCallback(
    (path: string, line?: number, errorLabel = path) => {
      if (sourcePreview?.file.path !== path && !confirmLeaveFilesIfDirty()) return;
      openSourcePath(path, line, errorLabel);
    },
    [confirmLeaveFilesIfDirty, openSourcePath, sourcePreview?.file.path]
  );

  // Tab-switch helper. Going to / staying on the Files tab is
  // always allowed; leaving Files while the editor is dirty
  // prompts the user. Returns true if the navigation should
  // proceed so the caller can fold it into chained state
  // updates without re-prompting.
  //
  // `keepMobile: true` opts out of the `setMobilePanel(next)`
  // call. Desktop callers (the right-panel tab bar) pass this so
  // `mobilePanel` stays at "agent" and the resize handle keeps
  // rendering across tabs. Mobile callers (the header nav) want
  // the opposite: they expect `mobilePanel` to follow the
  // chosen tab, so they call without `keepMobile` and then
  // setMobilePanel(next) themselves. Codex P2 review, PR #422.
  //
  // The `mobilePanel` write is also gated on `!isDesktopViewport`
  // for the non-`keepMobile` callers (e.g. the PR badge in the
  // desktop header, `useEffect` for `prPanelRequestId`). On
  // desktop, those callers would otherwise flip `mobilePanel`
  // away from "agent" — which silently hides the resize handle
  // and prevents the side-panel toggle from closing the panel
  // (the render guard matches on `mobilePanel === "files"` too).
  // The `keepMobile: true` callers are unaffected because the
  // write is already skipped below.
  const requestRightTab = useCallback(
    (
      next: RightPanelTab,
      options: { alsoClosePanel?: boolean; keepMobile?: boolean } = {}
    ): boolean => {
      const isOnFiles = rightTab === "files";
      const isStayingOnFiles = next === "files";
      if (isOnFiles && !isStayingOnFiles && !confirmLeaveFilesIfDirty()) {
        return false;
      }
      setRightTab(next);
      if (next === "terminal") {
        if (options.alsoClosePanel) {
          setTerminalOpen(false);
        }
        if (!options.keepMobile && mobilePanel !== "agent" && !isDesktopViewport) {
          setMobilePanel("terminal");
        }
      } else {
        setTerminalOpen(true);
        if (!options.keepMobile && !isDesktopViewport) {
          setMobilePanel(next);
        }
      }
      return true;
    },
    [rightTab, confirmLeaveFilesIfDirty, mobilePanel, isDesktopViewport]
  );

  useEffect(() => {
    if (prPanelRequestId === undefined) return;
    requestRightTab("pr");
    onPrPanelRequestHandled?.();
    // Only a new request id should open the tab, not tab-state changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prPanelRequestId]);

  const openSourceReference = useCallback((reference: OpenSourceReferenceOptions) => {
    if (rightTab === "files" && sourceEditorDirty && sourcePreview?.file.path !== reference.path && !confirmLeaveFilesIfDirty()) return;
    openSourcePath(reference.path, reference.line, reference.label);
  }, [openSourcePath, rightTab, sourceEditorDirty, sourcePreview?.file.path, confirmLeaveFilesIfDirty]);

  // Files-panel keyboard shortcuts (issue #313):
  //   - Toggle: open the right panel on the `files` tab if it isn't
  //     already showing the file explorer; otherwise close the right
  //     panel entirely (mirrors VS Code / Cursor semantics).
  //   - Search: open the fuzzy file finder overlay. We intentionally
  //     do NOT close the right panel — the dialog is a modal that
  //     floats above the rest of the UI (matches VS Code / Cursor,
  //     where Cmd+P leaves the explorer in place). When the user
  //     picks a file, `openSourcePath` re-opens / focuses the panel
  //     on the `files` tab.
  //
  // The close-branch condition mirrors the JSX that decides whether
  // the files panel is actually on screen: it's visible whenever
  // `rightTab === "files"` AND the right panel itself is rendered
  // (either `terminalOpen` on desktop, or any non-`"agent"` value
  // of `mobilePanel` on mobile). The previous check demanded
  // `mobilePanel === "files"` literally, which never held on
  // desktop because desktop's `mobilePanel` stays at its default
  // `"agent"` — so Cmd+B while the explorer was already visible
  // would silently *re-open* it instead of closing (issue #313
  // review feedback).
  const filesPanelVisible =
    rightTab === "files" && (terminalOpen || mobilePanel !== "agent");
  const handleFilesPanelToggle = useCallback(() => {
    if (filesPanelVisible) {
      setTerminalOpen(false);
      if (!confirmLeaveFilesIfDirty()) return;
      setRightTab("terminal");
      // The close branch resets `mobilePanel` to "agent" so a
      // future phone-mode render doesn't keep the Files panel
      // pinned full-screen. On desktop this is a no-op because
      // `mobilePanel` is already at its default "agent".
      setMobilePanel("agent");
      return;
    }
    setTerminalOpen(true);
    setRightTab("files");
    // Mobile uses `mobilePanel` to pick the full-screen panel;
    // desktop owns the right-panel visibility via `terminalOpen`
    // and the tab via `rightTab`. Setting `mobilePanel` on
    // desktop would re-introduce the regression where the
    // resize handle vanishes and the toggle button stops
    // closing the panel.
    if (!isDesktopViewport) {
      setMobilePanel("files");
    }
  }, [filesPanelVisible, confirmLeaveFilesIfDirty, isDesktopViewport]);

  const handleFilesPanelSearch = useCallback(() => {
    // Open the file finder as a modal overlay; leave the right
    // panel alone so the user doesn't lose the explorer's context
    // (matches the VS Code / Cursor behaviour where Cmd+P leaves
    // the explorer in place). Picking a result routes through
    // `openSourcePath`, which then focuses the panel on `files`.
    setFileFinderOpen(true);
  }, []);

  useFilePanelShortcuts({
    bindings: shortcutBindings ?? null,
    onToggle: handleFilesPanelToggle,
    onSearch: handleFilesPanelSearch,
  });

  // The live preview pane (state + `<webview>` + bridge socket) is owned by the
  // app-level pool, keyed by `projectId:worktreeId` to match the worktree the
  // server resolves from the agent's cwd. Keeping it above the (remounting)
  // SessionView lets the browser survive session/worktree switches (issue #158).
  const browserKey = activeWorktree ? `${projectId}:${activeWorktree.id}` : null;
  const previewPane = usePreviewPane(browserKey);
  const openPreviewUrl = usePreviewOpen();

  // Bring the Preview tab forward when an agent opens a URL on this pane.
  const surfacePreview = useCallback(() => {
    if (rightTab === "files" && !confirmLeaveFilesIfDirty()) return;
    setTerminalOpen(true);
    setRightTab("preview");
    // `mobilePanel` is mobile-only — see `openSourcePath` for the
    // same pattern. Setting it on desktop would break the resize
    // handle / close-button invariants.
    if (!isDesktopViewport) {
      setMobilePanel("preview");
    }
  }, [rightTab, confirmLeaveFilesIfDirty, isDesktopViewport]);

  useActivePreviewPane({
    key: browserKey,
    projectRoot: previewProjectRoot,
    placeholder: previewPlaceholder,
    onSurface: surfacePreview,
  });

  const previewActions = useMemo<PreviewActions>(() => ({
    available: previewAvailable,
    open: (url: string) => {
      if (browserKey) openPreviewUrl(browserKey, url);
    },
  }), [previewAvailable, browserKey, openPreviewUrl]);

  const handleStructuredUserInputSubmit = async (
    requestId: string,
    questions: UserInputQuestion[]
  ) => {
    const targetSessionId = activeStreamSessionId ?? sessionId;
    if (!targetSessionId) return;

    const answers = Object.fromEntries(
      questions.map((question) => [question.id, userInputDraft[question.id]])
    );

    setSubmittingUserInput(true);
    try {
      const result = await submitSessionUserInput(projectId, targetSessionId, answers, worktreeId);
      setUserInputDraft({});
      setStreamItems((prev) =>
        prev.filter(
          (item) => item.type !== "user_input_requested" || item.id !== requestId
        )
      );
      fetchEvents(projectId, targetSessionId, worktreeId)
        .then((evts) => commitEvents(targetSessionId, evts))
        .catch(() => {});
      // Submitting the structured-input form is the "I'm done with this
      // session for now" moment, same as sending a message: schedule
      // the focus-advance countdown. Dismiss
      // (handleStructuredUserInputDismiss) is the explicit stay signal
      // and is intentionally not wired to advance (issue #277).
      if (onFocusAdvanceAfterSend) {
        if (targetSessionId) {
          onFocusAdvanceAfterSend(targetSessionId);
        } else {
          focusAdvanceOnAttachRef.current = true;
        }
      }
      if (result.resumeMessage) {
        const resumeStart: QueuedStreamStart = {
          message: result.resumeMessage,
          pendingVisibleMessage: "Answered agent request",
          modeOverride: result.resumeMode,
          resumeSessionId: targetSessionId,
        };
        if (!composerReady || streamingRef.current || eventSourceRef.current) {
          setQueuedStreamStart(resumeStart);
        } else if (
          !(await startAgentStream(
            resumeStart.message,
            resumeStart.pendingVisibleMessage,
            resumeStart.modeOverride,
            resumeStart.resumeSessionId
          ))
        ) {
          setStreamItems((prev) => [
            ...prev,
            {
              type: "error",
              text: "Could not resume the agent. Please retry your answer.",
              at: Date.now(),
            },
          ]);
        }
      }
    } catch (error) {
      setStreamItems((prev) => [
        ...prev,
        {
          type: "error",
          text: error instanceof Error ? error.message : "Failed to submit user input",
          at: Date.now(),
        },
      ]);
    } finally {
      setSubmittingUserInput(false);
    }
  };

  const handleStructuredUserInputDismiss = async (requestId: string) => {
    const targetSessionId = activeStreamSessionId ?? sessionId;
    if (!targetSessionId) return;

    setSubmittingUserInput(true);
    try {
      await dismissSessionUserInput(projectId, targetSessionId, worktreeId);
      setUserInputDraft({});
      setStreamItems((prev) =>
        prev.filter(
          (item) => item.type !== "user_input_requested" || item.id !== requestId
        )
      );
      fetchEvents(projectId, targetSessionId, worktreeId)
        .then((evts) => commitEvents(targetSessionId, evts))
        .catch(() => {});
    } catch (error) {
      setStreamItems((prev) => [
        ...prev,
        {
          type: "error",
          text: error instanceof Error ? error.message : "Failed to dismiss user input",
          at: Date.now(),
        },
      ]);
    } finally {
      setSubmittingUserInput(false);
    }
  };

  const handleToolApproval = async (
    requestId: string,
    decision: ToolApprovalDecision
  ) => {
    const targetSessionId = activeStreamSessionId ?? sessionId;
    if (!targetSessionId) return;

    setSubmittingApprovalId(requestId);
    // Drop the prompt immediately; the run continues on the live SSE stream
    // with the decision applied.
    setStreamItems((prev) =>
      prev.filter(
        (item) => item.type !== "tool_approval_requested" || item.id !== requestId
      )
    );
    try {
      await submitToolApproval(projectId, targetSessionId, requestId, decision, worktreeId);
      fetchEvents(projectId, targetSessionId, worktreeId)
        .then((evts) => commitEvents(targetSessionId, evts))
        .catch(() => {});
      // Resolving an approval card is the same "I'm done with this session
      // for now" moment as sending a message: schedule the focus-advance
      // countdown so the user doesn't have to hit Next manually. Deny
      // is the explicit "I want to stay and reconsider" signal, so it
      // doesn't advance (issue #277).
      if (onFocusAdvanceAfterSend && decision !== "deny") {
        if (targetSessionId) {
          onFocusAdvanceAfterSend(targetSessionId);
        } else {
          focusAdvanceOnAttachRef.current = true;
        }
      }
    } catch (error) {
      setStreamItems((prev) => [
        ...prev,
        {
          type: "error",
          text: error instanceof Error ? error.message : "Failed to submit approval",
          at: Date.now(),
        },
      ]);
    } finally {
      setSubmittingApprovalId(null);
    }
  };

  const selectedModelName = (() => {
    const model = models.find((m) => m.id === selectedModel);
    if (!model) return selectedModel;
    const providerLabel = modelProviderLabel(model);
    // For Anita we always show provider - model because the same model name
    // can be available from multiple providers (e.g., local Ollama vs. Ollama
    // Cloud). For other agents (codex, claude) the provider is implicit, so
    // we keep showing just the model name.
    if (selectedProvider === "anita" && providerLabel) {
      return `${providerLabel} - ${model.name}`;
    }
    return model.name;
  })();
  const selectedReasoningEffortLabel =
    REASONING_EFFORT_OPTIONS.find((option) => option.value === selectedReasoningEffort)?.label ??
    selectedReasoningEffort;
  const streamBelongsToCurrentView =
    streamItems.length === 0 ||
    (activeStreamSessionId
      ? activeStreamSessionId === sessionId ||
        (!sessionId && pendingAttachedSessionIdRef.current === activeStreamSessionId)
      : !sessionId);
  // The acknowledgement and a transcript refresh can arrive in either order.
  const visibleStreamItems = useMemo(
    () => streamBelongsToCurrentView ? hideReplayedCodexSteers(streamItems, events) : EMPTY_STREAM_ITEMS,
    [events, streamBelongsToCurrentView, streamItems],
  );
  const latestStructuredInputRequestFromStream =
    [...visibleStreamItems]
      .reverse()
      .find(
        (item): item is Extract<StreamItem, { type: "user_input_requested" }> =>
          item.type === "user_input_requested"
      ) ?? null;
  const latestStructuredInputRequest =
    latestStructuredInputRequestFromStream
      ? latestStructuredInputRequestFromStream
      : (() => {
          const pendingRequest = getLatestPendingUserInputRequest(events);
          return pendingRequest
            ? {
                type: "user_input_requested" as const,
                id: pendingRequest.eventId,
                questions: pendingRequest.questions,
              }
            : null;
        })();
  const showPendingMessage = pendingMessageAfterRefresh(
    pendingMessage,
    events,
    pendingMessageAfterEventIdRef.current,
    pendingSentMessageRef.current,
  ) !== null;
  const showComposerDetails = composerLayout.showDetails;
  const composerPlaceholder = steerInProgress
    ? "Steering…"
    : streaming
      ? IS_TOUCH_DEVICE
        ? "Send to queue"
        : `Enter to queue · ${STEER_KEY_LABEL} to steer`
      : availableSkills.length > 0
        ? "Describe what you want to build… type / for a skill, @ to mention a file"
        : sessionId
          ? "Ask for follow-up changes — type @ to mention a file"
          : "Describe what you want to build… type @ to mention a file";
  const renderComposerActions = (expanded: boolean) => (
    <div
      className={`flex shrink-0 items-center justify-end gap-2 ${
        expanded ? "self-end sm:self-auto" : ""
      }`}
    >
      {!streaming && canAttachMore && (
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          title={
            !providerSupportsAttachments
              ? `${selectedProvider} does not support attachments`
              : !modelSupportsAttachments
                ? "Selected model does not support attachments"
                : "Attach files"
          }
          className="flex h-8 w-8 items-center justify-center rounded-full border border-border text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <Paperclip className="h-3.5 w-3.5" />
        </button>
      )}
      {streaming && (
        <button
          type="button"
          onClick={handleStop}
          title="Stop"
          className="flex h-8 w-8 items-center justify-center rounded-full border border-border text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
        >
          <Square className="h-3.5 w-3.5" />
        </button>
      )}
      <Button
        type="submit"
        size="icon"
        title={
          streaming &&
          !hasComposerContent &&
          steerableQueuedMessage
            ? "Send queued message (interrupt)"
            : streaming
              ? "Queue for next run"
              : "Send"
        }
        disabled={
          activeWorktree?.presence === "removed" ||
          activeWorktree?.presence === "missing" ||
          steerInProgress ||
          (!hasComposerContent && !(streaming && steerableQueuedMessage)) ||
          !composerReady ||
          (streaming && !(activeStreamSessionId ?? sessionId))
        }
        className="h-8 w-8 rounded-full"
      >
        {streaming ? (
          <Plus className="h-4 w-4" />
        ) : (
          <ArrowUp className="h-4 w-4" />
        )}
      </Button>
    </div>
  );
  const waitingForStructuredInput = Boolean(latestStructuredInputRequest);
  // Live approvals render inline as stream items; this covers the reload case
  // where only persisted events exist and an approval is still pending.
  const pendingToolApprovalFromStream = visibleStreamItems.some(
    (item) => item.type === "tool_approval_requested"
  );
  const streamHasSettledToolApprovals = visibleStreamItems.some(
    (item) => item.type === "error" || item.type === "run_cancelled"
  );
  const pendingToolApproval = pendingToolApprovalFromStream
    ? null
    : getLatestPendingToolApproval(events, {
        hasSettledStreamItem: streamHasSettledToolApprovals,
      });
  const waitingForToolApproval =
    pendingToolApprovalFromStream || Boolean(pendingToolApproval);
  const eventRenderItems = useMemo(
    () => groupEventsForRender(pendingTurn ? [...events, pendingTurn] : events),
    [events, pendingTurn],
  );
  const streamRenderItems = useMemo(
    () => groupStreamItemsForRender(visibleStreamItems),
    [visibleStreamItems]
  );

  const conversationFocusCountdown = getConversationCountdown(
    focusAdvanceCountdown,
    sessionId,
  );

  // Floating bar runtime rows (issue #339): delayed follow-up in the
  // queue (`runAt`) and live monitors. The hook polls on a
  // single 2s tick — fast enough for the countdown label, cheap
  // enough that two endpoints per tick is fine. The mobile variant
  // of the panel ignores both props (desktop-only), but we still
  // pass them so the same hook + state feeds both mount points.
  const sessionRuntime = useSessionRuntimeState(projectId, sessionId, worktreeId);
  const stopMonitor = (id: string) => {
    void stopSessionMonitor(id).catch((error: unknown) => toast.error(error instanceof Error ? error.message : "Failed to stop monitor"));
  };

  // Branch-this-conversation affordance (issue #364, UI). We pass the
  // callback down through both the persisted timeline (EventBlock)
  // and the live stream (streamRenderItems) so every assistant turn
  // gets the same fork icon. `branching` is true while a branch
  // request for the current source session is in flight — keeps the
  // icon in its loading state and disables the button so a second
  // click can't double-fire. The current source is whichever
  // session owns the live stream, falling back to the route session
  // id when the stream is dormant (scrolled-back timeline).
  const onBranch = isCoordinator
    ? undefined
    : handleBranchCurrent;
  const branching =
    (branchingSessionId !== null &&
      branchingSessionId === (activeStreamSessionId ?? sessionId)) ||
    false;
  // The branch icon goes at the end of every *response*, not on every
  // paragraph and not only on the last response. One agent turn emits
  // many `assistant_response` events (roughly one per paragraph), so
  // the icon lands on the last one of each turn — a turn being the run
  // of events between two user messages. Copy stays on every block;
  // that one genuinely is per-paragraph.
  const branchableEventKeys = useMemo(() => {
    const keys = new Set<string>();
    // The last assistant block seen since the current turn began. A
    // user message closes the turn and promotes it; anything else
    // (tool calls, reasoning, diffs) leaves it alone, so trailing
    // tool work after the prose doesn't steal the icon.
    let pendingKey: string | null = null;
    for (const render of eventRenderItems) {
      if (render.kind === "working_group") continue;
      if (render.event.type === "user_message" || render.event.data?.proactive === true) {
        if (pendingKey) {
          keys.add(pendingKey);
          pendingKey = null;
        }
      }
      if (
        render.event.type === "assistant_response" &&
        assistantResponseHasText(render.event)
      ) {
        pendingKey = render.key;
      }
    }
    // The final turn has no user message after it to close it.
    if (pendingKey) keys.add(pendingKey);
    return keys;
  }, [eventRenderItems]);
  // The live stream is the in-flight response; its last assistant block
  // is that response's current end, so it carries the icon too.
  const lastStreamBranchableKey = useMemo(() => {
    for (let i = streamRenderItems.length - 1; i >= 0; i -= 1) {
      const render = streamRenderItems[i];
      if (render.kind === "item" && render.item.type === "assistant") {
        return render.key;
      }
    }
    return null;
  }, [streamRenderItems]);

  const mobileSidebarCloseRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!mobileSidebarOpen) return;
    const desktopViewport = window.matchMedia("(min-width: 768px)");
    const closeOnDesktop = () => {
      if (desktopViewport.matches) onMobileSidebarClose?.();
    };
    closeOnDesktop();
    desktopViewport.addEventListener("change", closeOnDesktop);
    return () => desktopViewport.removeEventListener("change", closeOnDesktop);
  }, [mobileSidebarOpen, onMobileSidebarClose]);

  const mobileSidebarTabs: { id: MobilePanel; label: string; icon: React.ReactNode }[] = [
    { id: "agent" as const, label: "Agent", icon: <MessageSquare className="h-4 w-4" /> },
    ...(task ? [{ id: "task" as const, label: "Task", icon: <ListChecks className="h-4 w-4" /> }] : []),
    { id: "terminal" as const, label: "Terminal", icon: <TerminalSquare className="h-4 w-4" /> },
    ...(gitDiffFiles.length > 0 || branchDiffFiles.length > 0
      ? [{ id: "changes" as const, label: "Changes", icon: <Diff className="h-4 w-4" /> }]
      : []),
    { id: "files" as const, label: "Files", icon: <FileCode className="h-4 w-4" /> },
    ...(pullRequest
      ? [{ id: "pr" as const, label: `PR #${pullRequest.number}`, icon: <PullRequestStateIcon state={pullRequest.state} className="h-4 w-4" /> }]
      : []),
    ...(previewAvailable
      ? [{ id: "preview" as const, label: "Preview", icon: <Globe2 className="h-4 w-4" /> }]
      : []),
  ];

  const selectMobilePanel = (panel: MobilePanel) => {
    if (panel === "agent") {
      if (mobilePanel === "files" && !confirmLeaveFilesIfDirty()) return;
      setMobilePanel("agent");
      setTerminalOpen(false);
    } else {
      if (!requestRightTab(panel)) return;
      setMobilePanel(panel);
    }
    onMobileSidebarClose?.();
  };

  return (
    <>
      <Dialog open={coordinatorSwitch.selection !== null} onOpenChange={(open) => { if (!open) coordinatorSwitch.cancel(); }}>
        <DialogContent showCloseButton={!coordinatorSwitch.busy}>
          <DialogTitle>Switch coordinator?</DialogTitle>
          <DialogDescription>Controller will create a new coordinator session with the selected agent and model, prepare a short handoff of the current objective, relevant decisions and blockers, and make it this project's Coordinator. It can read current tasks and project memory on demand. Pending work stays on the previous conversation; its link is included in the handoff.</DialogDescription>
          {coordinatorSwitch.error && <p role="alert" className="text-sm text-destructive">{coordinatorSwitch.error}</p>}
          <DialogFooter>
            <Button variant="outline" disabled={coordinatorSwitch.busy} onClick={coordinatorSwitch.cancel}>Cancel</Button>
            <Button disabled={coordinatorSwitch.busy} onClick={() => void coordinatorSwitch.confirm()}>{coordinatorSwitch.busy ? "Preparing handoff…" : "Create coordinator"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {sessionId && (
        <Dialog open={mobileSidebarOpen} onOpenChange={(open) => { if (!open) onMobileSidebarClose?.(); }}>
          <DialogContent
            showCloseButton={false}
            initialFocus={mobileSidebarCloseRef}
            finalFocus={mobileSidebarTriggerRef ?? true}
            className="fixed inset-y-0 right-0 left-auto top-0 bottom-0 m-0 flex h-dvh w-[min(20rem,calc(100vw-2rem))] max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-none border-l border-border bg-sidebar p-0 shadow-xl ring-0 md:hidden"
          >
            <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
              <div className="flex min-w-0 items-center gap-2">
                <DialogTitle className="text-sm font-medium">Session</DialogTitle>
                {diffSummary ? (
                  <span
                    className="shrink-0 font-mono text-xs text-muted-foreground"
                    aria-label={`${diffSummary.added} lines added, ${diffSummary.deleted} lines deleted`}
                  >
                    <span className="text-green-400/90">+{diffSummary.added}</span>{" "}
                    <span className="text-red-400/90">-{diffSummary.deleted}</span>
                  </span>
                ) : null}
              </div>
              <button ref={mobileSidebarCloseRef} type="button" aria-label="Close session sidebar" onClick={onMobileSidebarClose} className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"><X className="h-4 w-4" /></button>
            </div>
            <div className="flex-1 space-y-4 overflow-y-auto p-3">
              {onFocusSkip && onFocusDone && onToggleAutoAdvance && (
                <FocusConversationControls
                  variant="sidebar"
                  bindings={shortcutBindings}
                  taskStatus={task?.status ?? null}
                  autoAdvance={autoAdvance}
                  onNext={() => { onMobileSidebarClose?.(); onFocusSkip(); }}
                  onDone={() => { onMobileSidebarClose?.(); onFocusDone(); }}
                  onReopen={() => { if (task) onReopenTask?.(task); }}
                  onToggleAutoAdvance={onToggleAutoAdvance}
                  countdown={conversationFocusCountdown}
                  parent={relationships?.parentSession ?? null}
                  children={isCoordinator ? [] : relationships?.children ?? []}
                  currentProjectId={projectId}
                  onOpenConversation={(target) => { onMobileSidebarClose?.(); onOpenConversation?.(target); }}
                  delayRunAt={sessionRuntime.delayRunAt}
                  delayMessagePreview={sessionRuntime.delayMessagePreview}
                  monitors={sessionRuntime.monitors}
                  wakes={sessionRuntime.wakes}
                  onCancelWake={(id) => void handleRemoveQueued(id)}
                  onStopMonitor={stopMonitor}
                  navigation={
                    <nav aria-label="Session views" className="flex flex-col gap-1 border-t border-blue-500/20 pt-2">
                      {isCoordinator && projectTaskQueue}
                      {mobileSidebarTabs.map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          onClick={() => selectMobilePanel(tab.id)}
                          aria-current={mobilePanel === tab.id ? "page" : undefined}
                          className={`flex w-full items-center gap-3 rounded-md px-2 py-2 text-left text-sm transition-colors ${mobilePanel === tab.id ? "bg-sidebar-accent text-sidebar-foreground" : "text-sidebar-foreground/80 hover:bg-sidebar-accent"}`}
                        >
                          {tab.icon}
                          {tab.label}
                        </button>
                      ))}
                      {onArchive ? (
                        <button
                          type="button"
                          onClick={() => {
                            onMobileSidebarClose?.();
                            onArchive();
                          }}
                          className="mt-1 flex w-full items-center gap-3 rounded-md border-t border-blue-500/20 px-2 py-2 text-left text-sm text-sidebar-foreground/80 transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground"
                          title="Archive session"
                          aria-label="Archive session"
                        >
                          <Archive className="h-4 w-4" />
                          Archive session
                        </button>
                      ) : null}
                    </nav>
                  }
                />
              )}
            </div>
          </DialogContent>
        </Dialog>
      )}
      {/* Header */}
      <header className="hidden md:flex h-14 shrink-0 items-center justify-between border-b border-border bg-background px-3 md:px-4">
        <div className="hidden md:flex flex-col justify-center min-w-0">
          {sessionId ? (
            <div className="group/title flex items-center gap-1.5 min-w-0">
              <h1 className="truncate text-sm font-medium">
                {sessionTitle || "Untitled conversation"}
              </h1>
              <button
                type="button"
                onClick={openTitleDialog}
                title="Rename conversation"
                aria-label="Rename conversation"
                className="shrink-0 rounded p-0.5 text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover/title:opacity-100 focus-visible:opacity-100"
              >
                <Pencil className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : (
            <h1 className="text-sm font-medium truncate">
              {project?.name ?? "Project"}
            </h1>
          )}
          {sessionId && (project?.name || activeWorktree?.name) && (
            <span className="block truncate text-[11px] text-muted-foreground">
              {project?.name ?? "Project"}
              {activeWorktree?.name ? ` / ${activeWorktree.name}` : ""}
            </span>
          )}
        </div>

        {/* Desktop: terminal toggle */}
        <div className="hidden md:flex items-center gap-2">
          {pullRequest && (
            <PullRequestBadge
              number={pullRequest.number}
              state={pullRequest.state}
              onClick={() => requestRightTab("pr")}
            />
          )}
          {(() => {
            const { added: headerAdded, deleted: headerDeleted } = summarizeDiffFiles(
              gitDiffFiles.length > 0 ? gitDiffFiles : branchDiffFiles
            );
            if (headerAdded === 0 && headerDeleted === 0) return null;
            return (
              <span className="font-mono text-xs">
                <span className="text-green-400/90">+{headerAdded}</span>{" "}
                <span className="text-red-400/90">-{headerDeleted}</span>
              </span>
            );
          })()}
          <div className="ml-3 flex items-center gap-1">
            {sessionId && onArchive && (
              <button
                type="button"
                onClick={onArchive}
                className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
                title="Archive session"
                aria-label="Archive session"
              >
                <Archive className="h-4 w-4" />
              </button>
            )}
          </div>
          <button
            onClick={() => setTerminalOpen(!terminalOpen)}
            className={`ml-2 rounded-md p-1.5 transition-colors ${
              terminalOpen
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:bg-accent hover:text-foreground"
            }`}
            title={terminalOpen ? "Hide panel" : "Show panel"}
          >
            <PanelRight className="h-4 w-4" />
          </button>
        </div>
      </header>

      {sessionId && (activeWorktree?.presence === "removed" || activeWorktree?.presence === "missing") && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-4 py-2 text-sm">
          <span>
            {activeWorktree.presence === "removed" ? "This worktree was removed." : "This worktree is missing."}
            {" "}The conversation is available as history.
          </span>
          <Button type="button" size="sm" onClick={() => void handleContinueOnMain()} disabled={continuingOnMain}>
            {continuingOnMain ? "Continuing…" : "Continue on main"}
          </Button>
        </div>
      )}

      {/* Rename conversation dialog */}
      <Dialog
        open={titleDialogOpen}
        onOpenChange={(open) => {
          if (!savingTitle) setTitleDialogOpen(open);
        }}
      >
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>Rename conversation</DialogTitle>
            <DialogDescription>
              Give this conversation a title to help you find it later.
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void commitTitle();
            }}
          >
            <input
              autoFocus
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              placeholder="Untitled conversation"
              className="w-full rounded-md border border-border bg-transparent px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring"
            />
            <DialogFooter className="mt-4">
              <DialogClose render={<Button type="button" variant="outline" />}>
                Cancel
              </DialogClose>
              <Button type="submit" disabled={savingTitle}>
                {savingTitle ? "Saving…" : "Save"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Fuzzy file finder — invoked by `filesPanelSearch` (default
          `cmd-p`, issue #313). Selecting a result runs the same
          `openSourcePath` path the Files tab uses, so the chosen
          file expands in the tree and the right panel snaps to the
          `files` tab. */}
      <FileFinderDialog
        open={fileFinderOpen}
        onOpenChange={setFileFinderOpen}
        projectId={projectId}
        worktreeId={worktreeId}
        recent={recentFilePaths}
        onSelect={requestOpenSourcePath}
        bindings={shortcutBindings ?? null}
      />

      {/* Composer attachment preview (#360). Sits at the SessionView
          root next to the rename and file-finder dialogs so the
          portal lands at the same layer regardless of which surface
          the user is currently looking at. */}
      <ImagePreviewDialog
        open={composerPreviewId !== null}
        item={
          composerPreviewId
            ? (() => {
                const target = composerAttachments.find(
                  (attachment) => attachment.id === composerPreviewId,
                );
                if (!target) return null;
                const fileName = getFileDisplayName(target.file);
                const mimeType = getFileMimeType(target.file);
                if (!target.previewUrl || !PREVIEWABLE_IMAGE_TYPES.has(mimeType)) {
                  return null;
                }
                return {
                  src: target.previewUrl,
                  name: fileName,
                  mimeType,
                };
              })()
            : null
        }
        onOpenChange={(open) => {
          if (!open) setComposerPreviewId(null);
        }}
      />

      {/* Main content area: chat + terminal side by side on desktop, tabbed on mobile */}
      <div className="flex flex-1 min-h-0">
        {/* Chat panel — hidden on mobile when terminal or changes tab is active */}
        <div className={`relative flex-col min-h-0 min-w-0 w-full ${
          sessionId && mobilePanel !== "agent" ? "hidden md:flex" : "flex"
        } flex-1`}>
          {sessionId && onFocusSkip && onFocusDone && onToggleAutoAdvance ? (
            <FocusConversationControls
              variant="desktop"
              navigation={isCoordinator ? <div className="min-w-0 max-h-80 overflow-y-auto overflow-x-hidden">{projectTaskQueue}</div> : undefined}
              bindings={shortcutBindings}
              taskStatus={task?.status ?? null}
              autoAdvance={autoAdvance}
              onNext={onFocusSkip}
              onDone={onFocusDone}
              onReopen={() => { if (task) onReopenTask?.(task); }}
              onToggleAutoAdvance={onToggleAutoAdvance}
              countdown={conversationFocusCountdown}
              parent={relationships?.parentSession ?? null}
              children={isCoordinator ? [] : relationships?.children ?? []}
              currentProjectId={projectId}
              onOpenConversation={onOpenConversation}
              delayRunAt={sessionRuntime.delayRunAt}
              delayMessagePreview={sessionRuntime.delayMessagePreview}
              monitors={sessionRuntime.monitors}
              wakes={sessionRuntime.wakes}
              onCancelWake={(id) => void handleRemoveQueued(id)}
              onStopMonitor={stopMonitor}
            />
          ) : null}

          {/* Messages / Events area */}
          <div className="relative flex flex-1 min-h-0 flex-col">
            <div
              ref={scrollContainerRef}
              onScroll={handleScroll}
              className="flex-1 overflow-y-auto min-h-0"
            >
            <ProjectRootContext.Provider value={activeWorktree?.path ?? project?.path}>
            <SelectionAddContext.Provider value={addSelection}>
            <OpenSourceReferenceContext.Provider value={openSourceReference}>
            <OpenConversationContext.Provider value={onOpenConversation}>
            <PreviewContext.Provider value={previewActions}>
            <div className="mx-auto max-w-3xl px-3 py-4 md:px-4 md:py-6">
              {!sessionId && events.length === 0 && streamItems.length === 0 && (
                <div className="flex flex-col items-center justify-center py-20">
                  <h2 className="text-lg font-medium text-muted-foreground">
                    Start a new thread
                  </h2>
                  <p className="mt-1 text-sm text-muted-foreground/70">
                    Send a message to begin working with the coding agent
                  </p>
                </div>
              )}

              {sessionId && initialEventsLoading && events.length === 0 && (
                <div
                  className="flex flex-col items-center justify-center py-20"
                  role="status"
                  aria-live="polite"
                  aria-label="Loading conversation"
                  data-testid="session-loading-indicator"
                >
                  <Loader2 className="h-6 w-6 animate-spin text-muted-foreground/70" />
                  <p className="mt-3 text-sm text-muted-foreground/70">
                    Loading conversation…
                  </p>
                </div>
              )}

              {/* Event timeline */}
              <div className="space-y-4">
                {loadingEarlier && (
                  <div
                    className="flex items-center justify-center gap-2 py-3 text-xs text-muted-foreground/80"
                    role="status"
                    aria-live="polite"
                    data-testid="session-loading-earlier-indicator"
                  >
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>Loading earlier…</span>
                  </div>
                )}
                {eventRenderItems.map((renderItem) => {
                  if (renderItem.kind === "working_group") {
                    const groupEvents = renderItem.events;
                    if (groupEvents.length === 1) {
                      return (
                        <WorkingShell key={renderItem.key}>
                          <WorkingChildEvent event={groupEvents[0]} />
                        </WorkingShell>
                      );
                    }
                    const startMs = Date.parse(groupEvents[0].timestamp);
                    const endMs = Date.parse(
                      groupEvents[groupEvents.length - 1].timestamp
                    );
                    const stepCount = groupEvents.filter(
                      (e) => e.type === "tool_call"
                    ).length;
                    return (
                      <WorkingBlock
                        key={renderItem.key}
                        startMs={startMs}
                        endMs={endMs}
                        stepCount={stepCount}
                      >
                        {groupEvents.map((event) => (
                          <WorkingChildEvent key={event.id} event={event} />
                        ))}
                      </WorkingBlock>
                    );
                  }
                  return (
                    <EventBlock
                      key={renderItem.key}
                      event={renderItem.event}
                      copiedId={copiedId}
                      onCopy={copyEventData}
                      onBranch={
                        branchableEventKeys.has(renderItem.key)
                          ? onBranch
                          : undefined
                      }
                      branching={branching}
                      hiddenPendingUserInputEventId={
                        visibleStreamItems.length === 0 ? latestStructuredInputRequest?.id : null
                      }
                    />
                  );
                })}
              </div>

              {/* Pending user message */}
              {pendingMessage && showPendingMessage && (() => {
                const { skillNames: pendingSkillNames, text: pendingVisible } =
                  parseSkillMarkers(pendingMessage);
                return (
                <div className="flex justify-end mt-4">
                  <div className="max-w-[85%]">
                    <AttachmentStrip attachments={pendingAttachments} />
                    <div className="rounded-2xl bg-secondary px-4 py-3 text-sm">
                      {pendingSkillNames.length > 0 && (
                        <div className="mb-1.5 flex flex-wrap justify-end gap-1">
                          {pendingSkillNames.map((skillName, index) => (
                            <span
                              key={`${skillName}-${index}`}
                              className="inline-flex items-center gap-1 rounded-full border border-border/60 bg-background/70 px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                            >
                              <Sparkles className="h-3 w-3 text-primary" />
                              <span>Skill: {skillName}</span>
                            </span>
                          ))}
                        </div>
                      )}
                      <CollapsibleUserMessage text={pendingVisible} />
                    </div>
                  </div>
                </div>
                );
              })()}

              {/* Stream output */}
              {visibleStreamItems.length > 0 && (
                <div className="mt-4 space-y-3">
                  {streamRenderItems.map((render, idx) => {
                    if (render.kind === "working_group") {
                      if (render.items.length === 1) {
                        return (
                          <WorkingShell key={render.key}>
                            <WorkingChildStreamItem item={render.items[0]} />
                          </WorkingShell>
                        );
                      }
                      const startMs = render.items[0].at;
                      const endMs = render.items[render.items.length - 1].at;
                      const stepCount = render.items.filter(
                        (it) => it.type === "tool_call"
                      ).length;
                      const live = streaming && idx === streamRenderItems.length - 1;
                      return (
                        <WorkingBlock
                          key={render.key}
                          startMs={startMs}
                          endMs={live ? undefined : endMs}
                          live={live}
                          stepCount={stepCount}
                        >
                          {render.items.map((item, j) => (
                            <WorkingChildStreamItem
                              key={`${render.startIndex}-${j}`}
                              item={item}
                            />
                          ))}
                        </WorkingBlock>
                      );
                    }

                    const item = render.item;

                    if (item.type === "user_message") {
                      const rawText = normalizeMarkdownText(item.text);
                      // Match the persisted-history path: the server
                      // emits the `<mentions>` block before the
                      // skill markers, so parse the mention block
                      // first. Doing it the other way round leaves
                      // the skill marker visible as prose and the
                      // skill chip unrendered.
                      const { mentions, text: afterMentions } =
                        parseMentionBlock(rawText);
                      // Selections (issue #416) come after mentions
                      // in the persisted history, so parse the
                      // selection block next.
                      const { selections, text: withoutMentions } =
                        parseSelectionBlock(afterMentions);
                      const { skillNames, text: visibleText } =
                        parseSkillMarkers(withoutMentions);
                      return (
                        <div key={render.key} className="flex justify-end">
                          <div className="max-w-[85%]">
                            <AttachmentStrip attachments={item.attachments} />
                            <div className="rounded-2xl bg-secondary px-4 py-3 text-sm">
                              {skillNames.length > 0 && (
                                <div className="mb-1.5 flex flex-wrap justify-end gap-1">
                                  {skillNames.map((skillName, index) => (
                                    <span
                                      key={`${skillName}-${index}`}
                                      className="inline-flex items-center gap-1 rounded-full border border-border/60 bg-background/70 px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                                    >
                                      <Sparkles className="h-3 w-3 text-primary" />
                                      <span>Skill: {skillName}</span>
                                    </span>
                                  ))}
                                </div>
                              )}
                              {mentions.length > 0 && (
                                <div className="mb-1.5 flex flex-wrap justify-end gap-1">
                                  {mentions.map((mention, index) => (
                                    <span
                                      key={`${mention.path}-${index}`}
                                      className="inline-flex items-center gap-1 rounded-full border border-border/60 bg-background/70 px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                                      title={`${mention.type}: ${mention.path}`}
                                    >
                                      {mention.type === "directory" ? (
                                        <Folder className="h-3 w-3 text-primary" />
                                      ) : (
                                        <FileCode className="h-3 w-3 text-primary" />
                                      )}
                                      <span className="font-mono">@{mention.path}</span>
                                    </span>
                                  ))}
                                </div>
                              )}
                              {selections.length > 0 && (
                                <div className="mb-1.5 flex flex-wrap justify-end gap-1">
                                  {selections.map((selection, index) => {
                                    const label = formatSelectionToken(
                                      selection.path,
                                      selection.ranges,
                                    );
                                    return (
                                      <span
                                        key={`${label}-${index}`}
                                        className="inline-flex items-center gap-1 rounded-full border border-primary/40 bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-foreground"
                                        title={label ?? selection.path}
                                      >
                                        <Diff className="h-3 w-3 text-primary" />
                                        <span className="font-mono">{label}</span>
                                      </span>
                                    );
                                  })}
                                </div>
                              )}
                              <CollapsibleUserMessage text={visibleText} />
                            </div>
                          </div>
                        </div>
                      );
                    }

                    if (item.type === "assistant") {
                      return (
                        <AssistantBlock
                          key={render.key}
                          text={item.text}
                          copiedId={copiedId === render.key ? render.key : null}
                          onCopy={() => copyStreamText(render.key, item.text)}
                          onBranch={
                            onBranch && render.key === lastStreamBranchableKey
                              ? () => onBranch()
                              : undefined
                          }
                          branching={branching}
                        />
                      );
                    }

                    if (item.type === "user_input_requested") {
                      return (
                        <UserInputRequestedBlock
                          key={render.key}
                          answers={
                            latestStructuredInputRequest?.id === item.id
                              ? userInputDraft
                              : undefined
                          }
                          questions={item.questions}
                          onAnswerSelect={
                            latestStructuredInputRequest?.id === item.id
                              ? (questionId, answer) =>
                                  setUserInputDraft((prev) => ({
                                    ...prev,
                                    [questionId]: answer,
                                  }))
                              : undefined
                          }
                          onSubmit={
                            latestStructuredInputRequest?.id === item.id
                              ? () => handleStructuredUserInputSubmit(item.id, item.questions)
                              : undefined
                          }
                          onDismiss={
                            latestStructuredInputRequest?.id === item.id
                              ? () => handleStructuredUserInputDismiss(item.id)
                              : undefined
                          }
                          submitting={submittingUserInput}
                        />
                      );
                    }

                    if (item.type === "tool_approval_requested") {
                      return (
                        <ToolApprovalBlock
                          key={render.key}
                          toolName={item.toolName}
                          input={item.input}
                          submitting={submittingApprovalId === item.id}
                          supportsAlwaysAllow={selectedProvider !== "anita"}
                          onDecision={(decision) =>
                            handleToolApproval(item.id, decision)
                          }
                        />
                      );
                    }

                    if (item.type === "tool_approval_response") {
                      return (
                        <div
                          key={render.key}
                          className="flex items-center gap-2 py-1 text-xs text-muted-foreground"
                        >
                          <div className="h-px flex-1 bg-border" />
                          <span>
                            {toolApprovalResponseLabel(item.decision, item.reason)}
                          </span>
                          <div className="h-px flex-1 bg-border" />
                        </div>
                      );
                    }

                    if (item.type === "thread_status") {
                      return null;
                    }

                    if (item.type === "error") {
                      return <ErrorBlock key={render.key} text={item.text} />;
                    }

                    if (item.type === "run_cancelled") {
                      return <CancelledBlock key={render.key} reason={item.reason} />;
                    }

                    return null;
                  })}
                </div>
              )}

              {visibleStreamItems.length === 0 && latestStructuredInputRequest && (
                <div className="mt-4">
                  <UserInputRequestedBlock
                    answers={userInputDraft}
                    questions={latestStructuredInputRequest.questions}
                    onAnswerSelect={(questionId, answer) =>
                      setUserInputDraft((prev) => ({
                        ...prev,
                        [questionId]: answer,
                      }))
                    }
                    onSubmit={() =>
                      handleStructuredUserInputSubmit(
                        latestStructuredInputRequest.id,
                        latestStructuredInputRequest.questions
                      )
                    }
                    onDismiss={() =>
                      handleStructuredUserInputDismiss(latestStructuredInputRequest.id)
                    }
                    submitting={submittingUserInput}
                  />
                </div>
              )}

              {pendingToolApproval && (
                <div className="mt-4">
                  <ToolApprovalBlock
                    toolName={pendingToolApproval.toolName}
                    input={pendingToolApproval.input}
                    submitting={submittingApprovalId === pendingToolApproval.requestId}
                    supportsAlwaysAllow={selectedProvider !== "anita"}
                    onDecision={(decision) =>
                      handleToolApproval(pendingToolApproval.requestId, decision)
                    }
                  />
                </div>
              )}

              {streaming && !waitingForStructuredInput && !waitingForToolApproval && (
                <div className="mt-4 flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>Working...</span>
                </div>
              )}

              <div ref={bottomRef} />
            </div>
            </PreviewContext.Provider>
            </OpenConversationContext.Provider>
            </OpenSourceReferenceContext.Provider>
            </SelectionAddContext.Provider>
            </ProjectRootContext.Provider>
            </div>
            {/* Keep the overlay outside the scroll content so it stays in
                the chat viewport, above the composer. */}
            <JumpToBottomButton
              scrollContainerRef={scrollContainerRef}
              onScrollToBottom={scrollToBottom}
            />
          </div>

          {/* Input */}
          <div className="shrink-0 border-t border-border bg-background px-3 pb-3 pt-2 md:px-4 md:pb-4 md:pt-3">
            <div className="mx-auto max-w-3xl">
              {visibleQueue.length > 0 && (
                <div className="mb-2 space-y-1">
                  <div className="flex items-center gap-1.5 px-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                    <StepForward className="h-3 w-3" />
                    <span>Queued ({visibleQueue.length})</span>
                  </div>
                  {visibleQueue.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-center gap-2 rounded-md border border-border bg-background/60 px-2 py-1.5 text-sm"
                    >
                      <span className="min-w-0 flex-1 truncate text-foreground">
                        {item.visibleText}
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleRemoveQueued(item.id)}
                        className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                        aria-label="Remove queued message"
                        title="Remove from queue"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (activeWorktree?.presence === "removed" || activeWorktree?.presence === "missing") return;
                  if (steerInProgress) return;
                  if (
                    streaming &&
                    !hasComposerContent &&
                    steerableQueuedMessage
                  ) {
                    // Secondary tap on Send while streaming with an empty
                    // composer: promote the first user-typed queued message into an
                    // interrupt (steer). Mirrors Cmd/Ctrl+Enter, but is
                    // reachable on mobile where that shortcut isn't
                    // available. `handleSteer` already handles the
                    // "promote queued to steer" branch when the composer is
                    // empty.
                    void handleSteer();
                    return;
                  }
                  if (streaming) void handleEnqueue();
                  else void handleSend(e);
                }}
              >
                <div
                  ref={composerRef}
                  data-testid="session-composer"
                  data-mobile-collapsed={
                    isMobileComposerViewport && !composerHasFocus ? "true" : undefined
                  }
                  className={`rounded-xl border border-border bg-input transition-[padding] md:p-3 ${
                    showComposerDetails ? "p-3" : "p-2.5"
                  }`}
                  onBlurCapture={(event) => {
                    // Mobile focus transitions around touch controls are not
                    // stable enough to drive visibility: a tapped button can
                    // blur again after its click and unmount its own picker.
                    // The document-level outside-pointer handler above owns
                    // mobile collapse instead.
                    if (isMobileComposerViewport) return;
                    if (
                      event.currentTarget.contains(
                        event.relatedTarget as Node | null,
                      )
                    ) {
                      return;
                    }
                    setComposerHasFocus(false);
                    setSkillPopoverOpen(false);
                    setMentionPopoverOpen(false);
                    setShowProviderPicker(false);
                    setShowReasoningEffortPicker(false);
                    setShowModelPicker(false);
                  }}
                  onDragOver={(event) => {
                    if (!canAttachMore) return;
                    event.preventDefault();
                  }}
                  onDrop={(event) => {
                    if (!canAttachMore) return;
                    event.preventDefault();
                    addComposerFiles(event.dataTransfer.files);
                  }}
                  onPaste={(event) => {
                    // Paste handles both pasting directly into the input and
                    // pasting onto the drop zone but not the textarea (events
                    // bubble up from the textarea). We forward any file items
                    // through the same `addComposerFiles` pipeline used by
                    // drag-and-drop and the file-picker button. For a plain
                    // text paste `extractFilesFromClipboard` returns [] so we
                    // leave the default browser behavior alone — the text
                    // still gets inserted into the textarea.
                    if (!canAttachMore) return;
                    const files = extractFilesFromClipboard(event.clipboardData);
                    if (files.length === 0) return;
                    event.preventDefault();
                    addComposerFiles(files);
                  }}
                >
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    className="hidden"
                    accept={attachmentAcceptMimeTypes.join(",")}
                    onChange={(event) => {
                      if (event.target.files?.length) {
                        if (isMobileComposerViewport) setComposerHasFocus(true);
                        addComposerFiles(event.target.files);
                      }
                      event.currentTarget.value = "";
                    }}
                  />
                  {showComposerDetails && activeSkills.length > 0 && !skillPopoverOpen && (
                    <div key="composer-skills" className="mb-2 flex flex-wrap items-center gap-1.5">
                      {activeSkills.map((skill, index) => (
                        <span
                          key={skill.name}
                          data-testid="active-skill-chip"
                          className="inline-flex items-center gap-1 rounded-full border border-border bg-background px-2 py-1 text-xs font-medium text-foreground"
                          title={skill.description || skill.name}
                        >
                          <Sparkles className="h-3 w-3 text-primary" />
                          <span>/{skill.name}</span>
                          <button
                            type="button"
                            onClick={() => removeSkill(index)}
                            className="ml-1 flex h-4 w-4 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                            aria-label={`Remove skill ${skill.name}`}
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </span>
                      ))}
                      {activeSkills.length > 1 && (
                        <button
                          type="button"
                          onClick={clearAllSkills}
                          className="text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                        >
                          Clear all
                        </button>
                      )}
                    </div>
                  )}
                  {showComposerDetails && activeMentions.length > 0 && !mentionPopoverOpen && (
                    <div key="composer-mentions" className="mb-2 flex flex-wrap items-center gap-1.5">
                      {activeMentions.map((mention, index) => (
                        <span
                          key={`${mention.path}-${index}`}
                          data-testid="active-mention-chip"
                          className="inline-flex items-center gap-1 rounded-full border border-border bg-background px-2 py-1 text-xs font-medium text-foreground"
                          title={`${mention.type}: ${mention.path}`}
                        >
                          {mention.type === "directory" ? (
                            <Folder className="h-3 w-3 text-primary" />
                          ) : (
                            <FileCode className="h-3 w-3 text-primary" />
                          )}
                          <span className="font-mono">@{mention.path}</span>
                          <button
                            type="button"
                            onClick={() => removeMention(index)}
                            className="ml-1 flex h-4 w-4 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                            aria-label={`Remove mention ${mention.path}`}
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </span>
                      ))}
                      {activeMentions.length > 1 && (
                        <button
                          type="button"
                          onClick={clearAllMentions}
                          className="text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                        >
                          Clear all
                        </button>
                      )}
                    </div>
                  )}
                  {/*
                   * Selection chip stack (issue #416). Renders
                   * alongside the existing `@`-mention strip but
                   * with a distinct visual treatment so the user
                   * can tell at a glance which is "file I uploaded"
                   * vs. "file I referenced by selection". The chip
                   * is non-editable in the middle: the user can
                   * backspace around it, click × to remove, or hit
                   * "Clear all" to wipe the stack. The selection
                   * itself (in the rendered diff) is intentionally
                   * NOT cleared — see the comment on
                   * `clearComposer`.
                   */}
                  {showComposerDetails && activeSelections.length > 0 && (
                    <div
                      key="composer-selections"
                      data-testid="composer-selections-strip"
                      className="mb-2 flex flex-wrap items-center gap-1.5"
                    >
                      {activeSelections.map((selection, index) => {
                        const token = formatSelectionToken(
                          selection.path,
                          selection.ranges,
                        );
                        const label = token ?? selection.path;
                        const preview = selection.preview
                          .split("\n")
                          .slice(0, 6)
                          .join("\n");
                        return (
                          <span
                            key={`${label}-${index}`}
                            data-testid="active-selection-chip"
                            className="inline-flex max-w-[20rem] items-center gap-1 rounded-full border border-primary/40 bg-primary/10 px-2 py-1 text-xs font-medium text-foreground"
                            title={
                              preview
                                ? `${label}\n\n${preview}`
                                : label
                            }
                          >
                            <Diff className="h-3 w-3 text-primary" />
                            <span className="truncate font-mono">{label}</span>
                            <button
                              type="button"
                              onClick={() => removeSelection(index)}
                              className="ml-1 flex h-4 w-4 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                              aria-label={`Remove selection ${label}`}
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </span>
                        );
                      })}
                      {activeSelections.length > 1 && (
                        <button
                          type="button"
                          onClick={clearAllSelections}
                          className="text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                        >
                          Clear all
                        </button>
                      )}
                    </div>
                  )}
                  <div key="composer-input" className="relative flex min-w-0 items-center gap-2">
                    <textarea
                      ref={textareaRef}
                      value={message}
                      onFocus={() => setComposerHasFocus(true)}
                      onChange={(e) => {
                        setMessage(e.target.value);
                        setCaretPos(e.target.selectionStart ?? e.target.value.length);
                        // Typing in the composer of the originating
                        // session signals "I want to keep working
                        // here" — cancel any pending auto-advance
                        // countdown. Don't cancel if the user is
                        // typing in some other session's view (the
                        // countdown target is different from the
                        // session they're in, which is the case
                        // where the user manually navigated and
                        // typed somewhere else — the right thing is
                        // still to advance to the queued target).
                        if (
                          focusAdvanceCountdown &&
                          focusAdvanceCountdown.sentFromSessionId === sessionId &&
                          e.target.value.length > 0
                        ) {
                          focusAdvanceCountdown.onCancel();
                        }
                      }}
                      onKeyDown={handleKeyDown}
                      onSelect={(e) =>
                        setCaretPos(e.currentTarget.selectionStart ?? 0)
                      }
                      placeholder={composerPlaceholder}
                      rows={1}
                      disabled={steerInProgress || activeWorktree?.presence === "removed" || activeWorktree?.presence === "missing"}
                      className="min-w-0 flex-1 resize-none overflow-y-auto bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none disabled:opacity-50"
                      style={{ maxHeight: "calc(1.25rem * 5)" }}
                    />
                    {composerLayout.showCompactActions && renderComposerActions(false)}
                    {showComposerDetails && skillPopoverOpen && filteredSkills.length > 0 && (
                      <div
                        role="listbox"
                        aria-label="Skills"
                        className="absolute bottom-full left-0 z-20 mb-1 w-[min(28rem,calc(100vw-2rem))] rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
                        onMouseDown={(e) => e.preventDefault()}
                      >
                        <div className="px-2 pb-1 pt-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                          Skills
                        </div>
                        <div className="max-h-64 overflow-y-auto">
                          {filteredSkills.map((entry, index) => {
                            const active = isSkillActive(entry);
                            return (
                            <button
                              key={entry.path}
                              ref={
                                index === skillHighlightIndex
                                  ? highlightedSkillRef
                                  : undefined
                              }
                              type="button"
                              role="option"
                              aria-selected={index === skillHighlightIndex}
                              aria-disabled={active}
                              disabled={active}
                              onClick={() => addSkillToStack(entry)}
                              onMouseEnter={() => setSkillHighlightIndex(index)}
                              className={`flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors ${
                                active
                                  ? "cursor-not-allowed opacity-50"
                                  : index === skillHighlightIndex
                                  ? "bg-accent text-accent-foreground"
                                  : "text-popover-foreground hover:bg-accent/60"
                              }`}
                            >
                              <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-1.5 text-sm font-medium">
                                  <span>/{entry.name}</span>
                                  <Badge variant="outline" className="text-[10px]">
                                    {entry.scope}
                                  </Badge>
                                  {active && (
                                    <span className="text-[10px] font-normal text-muted-foreground">
                                      added
                                    </span>
                                  )}
                                </div>
                                {entry.description && (
                                  <div className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                                    {entry.description}
                                  </div>
                                )}
                              </div>
                            </button>
                            );
                          })}
                        </div>
                        <div className="mt-1 flex items-center justify-between border-t border-border/60 px-2 py-1 text-[10px] text-muted-foreground">
                          <span>
                            <Kbd>↑</Kbd> <Kbd>↓</Kbd> to navigate
                          </span>
                          <span>
                            <Kbd>Tab</Kbd> to add · <Kbd>⇧Enter</Kbd> to add &amp; send · <Kbd>Esc</Kbd> to dismiss
                          </span>
                        </div>
                      </div>
                    )}
                    {showComposerDetails && mentionPopoverOpen && (
                      <div
                        role="listbox"
                        aria-label="Files"
                        className="absolute bottom-full left-0 z-20 mb-1 w-[min(28rem,calc(100vw-2rem))] rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
                        onMouseDown={(e) => e.preventDefault()}
                      >
                        <div className="flex items-center justify-between px-2 pb-1 pt-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                          <span>Files in worktree</span>
                          {mentionIndexTruncated && (
                            <span
                              className="font-normal normal-case text-muted-foreground/80"
                              title="Index reached the server's node cap; some paths may be missing."
                            >
                              truncated
                            </span>
                          )}
                        </div>
                        <div className="max-h-64 overflow-y-auto">
                          {filteredMentions.length === 0 ? (
                            <div className="px-2 py-1.5 text-xs text-muted-foreground">
                              {mentionCandidatesLoading
                                ? "Indexing worktree…"
                                : mentionCandidates.length === 0
                                ? "No files indexed."
                                : "No matches."}
                            </div>
                          ) : (
                            filteredMentions.map((entry, index) => {
                              const active = isMentionActive(entry);
                              return (
                                <button
                                  key={entry.relativePath}
                                  ref={
                                    index === mentionHighlightIndex
                                      ? highlightedMentionRef
                                      : undefined
                                  }
                                  type="button"
                                  role="option"
                                  aria-selected={index === mentionHighlightIndex}
                                  aria-disabled={active}
                                  disabled={active}
                                  onClick={() => addMention(entry)}
                                  onMouseEnter={() => setMentionHighlightIndex(index)}
                                  className={`flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors ${
                                    active
                                      ? "cursor-not-allowed opacity-50"
                                      : index === mentionHighlightIndex
                                      ? "bg-accent text-accent-foreground"
                                      : "text-popover-foreground hover:bg-accent/60"
                                  }`}
                                >
                                  {entry.type === "directory" ? (
                                    <Folder className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />
                                  ) : (
                                    <FileCode className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />
                                  )}
                                  <div className="min-w-0 flex-1">
                                    <div className="flex items-center gap-1.5 text-sm font-medium">
                                      <span className="truncate font-mono">
                                        @{entry.relativePath}
                                      </span>
                                      <Badge variant="outline" className="text-[10px]">
                                        {entry.type}
                                      </Badge>
                                      {active && (
                                        <span className="text-[10px] font-normal text-muted-foreground">
                                          added
                                        </span>
                                      )}
                                    </div>
                                  </div>
                                </button>
                              );
                            })
                          )}
                        </div>
                        <div className="mt-1 flex items-center justify-between border-t border-border/60 px-2 py-1 text-[10px] text-muted-foreground">
                          <span>
                            <Kbd>↑</Kbd> <Kbd>↓</Kbd> to navigate
                          </span>
                          <span>
                            <Kbd>Tab</Kbd> to add · <Kbd>Enter</Kbd> to add &amp; send · <Kbd>Esc</Kbd> to dismiss
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                  {showComposerDetails && composerAttachments.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {composerAttachments.map((attachment) => {
                        const fileName = getFileDisplayName(attachment.file);
                        const mimeType = getFileMimeType(attachment.file);
                        const canPreview =
                          !!attachment.previewUrl && PREVIEWABLE_IMAGE_TYPES.has(mimeType);
                        return (
                        <div
                          key={attachment.id}
                          className="flex max-w-56 items-center gap-2 rounded-md border border-border/70 bg-background/70 px-2 py-1.5 text-xs"
                        >
                          {canPreview ? (
                            <button
                              type="button"
                              onClick={() => setComposerPreviewId(attachment.id)}
                              aria-label={`Preview ${fileName}`}
                              title="Preview image"
                              className="flex h-8 w-8 shrink-0 cursor-zoom-in items-center justify-center overflow-hidden rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              <img
                                src={attachment.previewUrl}
                                alt=""
                                className="h-full w-full object-cover"
                              />
                            </button>
                          ) : (
                            <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
                          )}
                          <div className="min-w-0">
                            <div className="truncate text-foreground">{fileName}</div>
                            <div className="text-[10px] text-muted-foreground">
                              {formatBytes(attachment.file.size)}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => removeComposerAttachment(attachment.id)}
                            className="ml-1 flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                            title="Remove attachment"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </div>
                        );
                      })}
                    </div>
                  )}
                  {showComposerDetails && attachmentError && (
                    <div className="mt-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                      {attachmentError}
                    </div>
                  )}
                  {showComposerDetails && providerStatusMessage && (
                    <div className="mt-2 flex items-center justify-between gap-3 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                      <span className="min-w-0">{providerStatusMessage}</span>
                      <button
                        type="button"
                        onClick={loadAgentProviders}
                        disabled={!providersLoaded}
                        className="shrink-0 rounded px-2 py-1 font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        Retry
                      </button>
                    </div>
                  )}
                  {showComposerDetails && (
                  <div className="mt-2 flex items-center gap-2 sm:justify-between">
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 sm:gap-2">
                      {/* Agent provider + run-option pickers. */}
                      {(<>
                      <div className="relative" ref={providerPickerRef}>
                        <button
                          type="button"
                          // Provider picker is locked once a session
                          // exists and has been started. The empty-
                          // message branch shortcut (issue #364 +
                          // #381 P2) creates a session with real
                          // provider backing but flags it
                          // `unstarted: true` so the picker stays
                          // unlocked for the user's first turn — the
                          // spec calls for "the Agent selector is
                          // enabled on that first turn". After the
                          // first turn (unstarted=false), the picker
                          // locks back to the session's chosen
                          // provider.
                          onClick={() =>
                            (!sessionId || unstarted || isCoordinator) &&
                            setShowProviderPicker(!showProviderPicker)
                          }
                          disabled={!providerResolved || (!!sessionId && !unstarted && !isCoordinator)}
                          className={`flex min-w-0 max-w-full items-center gap-1 rounded-md px-2 py-1 text-sm text-muted-foreground transition-colors ${
                            sessionId && !unstarted && !isCoordinator
                              ? "opacity-50 cursor-not-allowed"
                              : "hover:bg-accent hover:text-foreground"
                          }`}
                        >
                          <span className="truncate">
                            {providerResolved ? agentProviders.find((p) => p.id === selectedProvider)?.name ?? selectedProvider : "Loading agent…"}
                          </span>
                          {(!sessionId || unstarted || isCoordinator) && (
                            <ChevronDown className="h-3 w-3" />
                          )}
                        </button>
                        {showProviderPicker && (
                          <div className="absolute bottom-full left-0 z-20 mb-1 w-40 max-w-[calc(100vw-2rem)] rounded-lg border border-border bg-popover p-1 shadow-lg">
                            {agentProviders.map((p) => (
                              <button
                                key={p.id}
                                type="button"
                                onClick={() => {
                                  // Explicit provider choice: drop any staged
                                  // draft model so this provider's default loads.
                                  if (isCoordinator && !unstarted) {
                                    requestCoordinatorSwitch(p.id, p.id === selectedProvider ? selectedModel : "");
                                    setShowProviderPicker(false);
                                    return;
                                  }
                                  if (p.id !== preferredProvider) {
                                    setPreferredModel("");
                                    setPreferredProvider(p.id);
                                  }
                                  setShowProviderPicker(false);
                                }}
                                className={`flex w-full items-center rounded-md px-3 py-2 text-sm text-left transition-colors ${
                                  selectedProvider === p.id
                                    ? "bg-accent text-accent-foreground"
                                    : "text-popover-foreground hover:bg-accent"
                                }`}
                              >
                                {p.name}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                      <span className="hidden text-muted-foreground/40 sm:inline">|</span>
                      {providerSupportsReasoningEffort && (
                        <>
                          {providerSupportsReasoningEffort && (
                            <>
                              <div className="relative" ref={reasoningEffortPickerRef}>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setShowReasoningEffortPicker(!showReasoningEffortPicker)
                                  }
                                  className="flex items-center gap-1 rounded-md px-2 py-1 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                                >
                                  {selectedReasoningEffortLabel}
                                  <ChevronDown className="h-3 w-3" />
                                </button>
                                {showReasoningEffortPicker && (
                                  <div className="absolute bottom-full left-0 z-20 mb-1 w-40 max-w-[calc(100vw-2rem)] rounded-lg border border-border bg-popover p-1 shadow-lg">
                                    {reasoningEffortOptions.map((option) => (
                                      <button
                                        key={option.value}
                                        type="button"
                                        onClick={() => {
                                          setSelectedReasoningEffort(option.value);
                                          setShowReasoningEffortPicker(false);
                                        }}
                                        className={`flex w-full items-center rounded-md px-3 py-2 text-sm text-left transition-colors ${
                                          selectedReasoningEffort === option.value
                                            ? "bg-accent text-accent-foreground"
                                            : "text-popover-foreground hover:bg-accent"
                                        }`}
                                      >
                                        {option.label}
                                      </button>
                                    ))}
                                  </div>
                                )}
                              </div>
                            </>
                          )}
                          {providerSupportsServiceTier && (
                            <button
                              type="button"
                              aria-pressed={selectedServiceTier === "fast"}
                              title={
                                selectedServiceTier === "fast"
                                  ? "Fast mode active"
                                  : "Fast mode inactive"
                              }
                              onClick={() =>
                                setSelectedServiceTier((tier) =>
                                  tier === "fast" ? "flex" : "fast"
                                )
                              }
                              className={`flex h-7 w-7 items-center justify-center rounded-md transition-colors ${
                                selectedServiceTier === "fast"
                                  ? "bg-amber-500/15 text-amber-500 hover:bg-amber-500/20"
                                  : "text-muted-foreground hover:bg-accent hover:text-foreground"
                              }`}
                            >
                              <Zap className="h-3.5 w-3.5" />
                            </button>
                          )}
                          <span className="hidden text-muted-foreground/40 sm:inline">|</span>
                        </>
                      )}
                      {/* Model picker */}
                          <div className="relative min-w-0 shrink-0 sm:w-auto" ref={modelPickerRef}>
                            <button
                              type="button"
                              onClick={() => {
                                if (!showModelPicker && catalog.ready && !models.length) catalog.retry();
                                setShowModelPicker(!showModelPicker);
                              }}
                              className="flex min-w-0 items-center justify-between gap-1 rounded-md px-2 py-1 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                            >
                              <span className="truncate">{selectedModelName || "Select model"}</span>
                              <ChevronDown className="h-3 w-3 shrink-0" />
                            </button>
                            {showModelPicker && (
                              <div className="absolute bottom-full left-0 z-20 mb-1 max-h-80 w-[min(calc(100vw-2rem),24rem)] overflow-y-auto rounded-lg border border-border bg-popover p-1 shadow-lg">
                                {models.length === 0 ? (
                                  <div className="px-3 py-2 text-xs text-muted-foreground">
                                    {catalog.ready ? "No models found. Reopen to retry." : "Loading models…"}
                                  </div>
                                ) : (
                                  Object.entries(
                                    models.reduce<Record<string, Model[]>>((acc, m) => {
                                      // Prefer the structured `group` field from
                                      // `anita models --json`; fall back to the
                                      // provider when the model list comes from
                                      // another source.
                                      const key = m.group || m.provider || "ollama";
                                      if (!acc[key]) acc[key] = [];
                                      acc[key].push(m);
                                      return acc;
                                    }, {})
                                  ).map(([group, providerModels]) => (
                                    <div key={group}>
                                      <div className="px-3 py-1.5 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                                        {group}
                                      </div>
                                      {providerModels.map((model) => {
                                        const caps = model.capabilities;
                                        const supportsAttachments =
                                          modelAcceptsAttachments(model);
                                        return (
                                        <button
                                          key={model.id}
                                          type="button"
                                          onClick={() => {
                                            // Explicit model choice supersedes
                                            // any staged draft model.
                                            if (isCoordinator && !unstarted) {
                                              requestCoordinatorSwitch(selectedProvider, model.id);
                                              setShowModelPicker(false);
                                              return;
                                            }
                                            setPreferredProvider(selectedProvider);
                                            setPreferredModel(model.id);
                                            setShowModelPicker(false);
                                          }}
                                          className={`flex w-full min-w-0 items-center gap-2 rounded-md px-3 py-2 text-left text-sm transition-colors ${
                                            selectedModel === model.id
                                              ? "bg-accent text-accent-foreground"
                                              : "text-popover-foreground hover:bg-accent"
                                          }`}
                                        >
                                          <span className="min-w-0 truncate font-mono text-xs">{model.name}</span>
                                          <span className="ml-auto flex shrink-0 items-center gap-1.5">
                                            {supportsAttachments && (
                                              <span
                                                title={
                                                  caps?.images && caps?.files
                                                    ? "Supports image and file attachments"
                                                    : caps?.images
                                                    ? "Supports image attachments"
                                                    : "Supports file attachments"
                                                }
                                              >
                                                <Paperclip
                                                  className="h-3 w-3 text-muted-foreground"
                                                  aria-label={
                                                    caps?.images && caps?.files
                                                      ? "Supports image and file attachments"
                                                      : caps?.images
                                                      ? "Supports image attachments"
                                                      : "Supports file attachments"
                                                  }
                                                />
                                              </span>
                                            )}
                                            {model.size && (
                                              <span className="text-xs text-muted-foreground">
                                                {model.size}
                                              </span>
                                            )}
                                          </span>
                                        </button>
                                        );
                                      })}
                                    </div>
                                  ))
                                )}
                              </div>
                            )}
                          </div>
                    </>)}
                    </div>
                    {renderComposerActions(true)}
                  </div>
                  )}
                </div>
              </form>
            </div>
          </div>
        </div>

        {/* Chat ↔ Right panel resize handle — desktop only. Driven
            by a pure helper so the visibility rule can be unit
            tested in isolation. The handle stays visible across
            every right-panel tab (Terminal / Changes / Files /
            PR / Preview); the previous gate
            `terminalOpen && mobilePanel === "agent"` used
            `mobilePanel` as a desktop proxy, which silently broke
            the Files tab (and any other code path that flipped
            `mobilePanel` to a non-"agent" value on desktop). */}
        {isRightPanelResizeHandleVisible({
          terminalOpen,
          mobilePanel,
          rightTab,
          isDesktopViewport,
        }) ? (
          <div
            {...rightPanelResize.handleProps}
            className={`hidden md:flex w-1.5 cursor-col-resize shrink-0 items-center justify-center bg-transparent hover:bg-border/50 active:bg-border transition-colors ${
              rightPanelResize.dragging ? "bg-border" : ""
            }`}
          />
        ) : null}

        {/* Right panel — desktop: side panel with Terminal/Changes/Files/PR/Preview tabs; mobile: full screen when a panel tab is active. The container class follows the viewport (not `mobilePanel`) for the same reason the resize-handle gate does: on a mobile-to-desktop transition, `mobilePanel` may still be a non-"agent" value, and the old `flex-1 md:w-1/2` class would set the flex basis to auto and silently override the inline `width` so the drag handle stops controlling the panel. The helper keeps the mobile full-screen mode (`flex-1`) and the desktop split (a width-friendly `hidden md:flex` so the inline width takes effect). */}
        {isRightPanelMounted({ terminalOpen, mobilePanel, rightTab, isDesktopViewport }) && (() => {
          const { added: changesAdded, deleted: changesDeleted } = summarizeDiffFiles(gitDiffFiles.length > 0 ? gitDiffFiles : branchDiffFiles);
          const hasChanges = gitDiffFiles.length > 0 || branchDiffFiles.length > 0;
          return (
          <div className={`flex flex-col min-h-0 min-w-0 overflow-hidden ${rightPanelContainerClass({ terminalOpen, mobilePanel, rightTab, isDesktopViewport })}`}
          style={getRightPanelInlineWidthStyle(
            { terminalOpen, mobilePanel, rightTab, isDesktopViewport },
            rightPanelResize.width,
          )}
          >
            {/* Tab bar — desktop only; mobile uses the header tabs */}
            <div className="hidden md:flex h-9 shrink-0 items-center border-b border-border bg-[#1c1c1e] px-2 gap-1">
              {task && (
                <button
                  onClick={() => requestRightTab("task", { keepMobile: true })}
                  className={`flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                    rightTab === "task"
                      ? "bg-accent/30 text-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <ListChecks className="h-3 w-3" />
                  Task
                </button>
              )}
              <button
                onClick={() => requestRightTab("terminal", { keepMobile: true })}
                className={`flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                  rightTab === "terminal"
                    ? "bg-accent/30 text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <TerminalSquare className="h-3 w-3" />
                Terminal
              </button>
              {hasChanges && (
                <button
                  onClick={() => requestRightTab("changes", { keepMobile: true })}
                  className={`flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                    rightTab === "changes"
                      ? "bg-accent/30 text-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <Diff className="h-3 w-3" />
                  Changes
                  <span className="font-mono text-[10px] text-muted-foreground/70">
                    <span className="text-green-400/90">+{changesAdded}</span>
                    {" "}
                    <span className="text-red-400/90">-{changesDeleted}</span>
                  </span>
                </button>
              )}
              <button
                onClick={() => requestRightTab("files", { keepMobile: true })}
                className={`flex min-w-0 items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                  rightTab === "files"
                    ? "bg-accent/30 text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
                title={sourcePreview?.file.relativePath ?? "Files"}
              >
                <FileCode className="h-3 w-3 shrink-0" />
                <span className="shrink-0">Files</span>
                {sourcePreview ? (
                  <span className="max-w-36 truncate font-mono text-[10px] text-muted-foreground/70">
                    {sourcePreview.file.relativePath}
                  </span>
                ) : null}
              </button>
              {pullRequest && (
                <button
                  onClick={() => requestRightTab("pr", { keepMobile: true })}
                  className={`flex min-w-0 items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                    rightTab === "pr"
                      ? "bg-accent/30 text-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                  title={`PR #${pullRequest.number} · ${pullRequest.title}`}
                >
                  <PullRequestStateIcon state={pullRequest.state} className="h-3 w-3 shrink-0" />
                  <span className="shrink-0">#{pullRequest.number}</span>
                </button>
              )}
              {previewAvailable && (
                <button
                  onClick={() => requestRightTab("preview", { keepMobile: true })}
                  className={`flex min-w-0 items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                    rightTab === "preview"
                      ? "bg-accent/30 text-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                  title={previewPane.state.url ?? "Preview"}
                >
                  <Globe2 className="h-3 w-3 shrink-0" />
                  <span className="shrink-0">Preview</span>
                  {previewPane.state.url ? (
                    <span className="max-w-36 truncate font-mono text-[10px] text-muted-foreground/70">
                      {previewPane.state.url}
                    </span>
                  ) : null}
                </button>
              )}
            </div>
            {rightTab === "terminal" && (
              <div className="flex h-9 shrink-0 items-center gap-1 overflow-x-auto border-b border-border bg-[#1c1c1e] px-2">
                {terminalTabs.map((tab) => {
                  const active = tab.id === activeTerminalId;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setActiveTerminalId(tab.id)}
                      className={`group flex h-7 max-w-40 shrink-0 items-center gap-1.5 rounded px-2 text-xs font-medium transition-colors ${
                        active
                          ? "bg-accent/30 text-foreground"
                          : "text-muted-foreground hover:bg-accent/20 hover:text-foreground"
                      }`}
                      title={tab.label}
                    >
                      <span className="min-w-0 truncate">{tab.label}</span>
                      {terminalTabs.length > 1 && (
                        <span
                          role="button"
                          tabIndex={0}
                          aria-label={`Close ${tab.label}`}
                          title={`Close ${tab.label}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            handleCloseTerminal(tab.id);
                          }}
                          onKeyDown={(event) => {
                            if (event.key === "Enter" || event.key === " ") {
                              event.preventDefault();
                              event.stopPropagation();
                              handleCloseTerminal(tab.id);
                            }
                          }}
                          className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted-foreground/70 opacity-70 transition-colors hover:bg-background/40 hover:text-foreground group-hover:opacity-100"
                        >
                          <X className="h-3 w-3" />
                        </span>
                      )}
                    </button>
                  );
                })}
                <button
                  type="button"
                  onClick={handleAddTerminal}
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent/20 hover:text-foreground"
                  title="New terminal"
                  aria-label="New terminal"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={handleRunProjectScript}
                  disabled={runScriptPending}
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent/20 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                  title="Run project script"
                  aria-label="Run project script"
                >
                  {runScriptPending ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Play className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>
            )}
            {/* Content area — terminal always mounted and sized, changes panel overlaid */}
            <div className="relative flex-1 min-h-0">
              <div className={`absolute inset-0 ${rightTab !== "terminal" ? "invisible pointer-events-none" : ""}`}>
                {terminalTabs.map((tab) => (
                  <div
                    key={tab.id}
                    className={`absolute inset-0 ${
                      tab.id !== activeTerminalId ? "invisible pointer-events-none" : ""
                    }`}
                  >
                    <Terminal
                      ref={(handle) => handleTerminalRef(tab.id, handle)}
                      projectId={projectId}
                      worktreeId={worktreeId}
                      terminalId={tab.id}
                    />
                  </div>
                ))}
              </div>
              {rightTab === "changes" && (gitDiffFiles.length > 0 || branchDiffFiles.length > 0) && (
                <div className="absolute inset-0 overflow-auto bg-background">
                  {/* The sidebar's `ChangesPanel` lives outside the
                      message-area context, so the same `SelectionAddContext`
                      (issue #416) is provided here. The composer's
                      chip stack is the destination for any line-range
                      selection the user makes in the local/branch diff
                      view. */}
                  <SelectionAddContext.Provider value={addSelection}>
                    <ChangesPanel
                      localFiles={gitDiffFiles}
                      branchFiles={branchDiffFiles}
                      projectRoot={activeWorktree?.path ?? project?.path}
                    />
                  </SelectionAddContext.Provider>
                </div>
              )}
              {rightTab === "files" && (
                <div className="absolute inset-0 overflow-hidden bg-background">
                  <SourceViewerPanel
                    onOpenFile={requestOpenSourcePath}
                    onBackToExplorer={confirmLeaveFilesIfDirty}
                    onDirtyChange={(dirty) => {
                      setSourceEditorDirty(dirty);
                      onSourceEditorDirtyChange?.(dirty);
                    }}
                    onDraftEdit={onSourceEditorDraftEdit}
                    onPreviewSaved={(saved) => {
                      // Keep the parent's `sourcePreview` cache
                      // in sync with the editor's saved content
                      // so the Files tab title and the file-tree
                      // active marker reflect the new bytes.
                      // We also bump the recent-files list with
                      // the saved relative path so it surfaces
                      // at the top of the fuzzy finder.
                      setSourcePreview((current) =>
                        current?.file.path === saved.path
                          ? {
                              ...current,
                              file: {
                                path: saved.path,
                                relativePath: saved.relativePath,
                                content: saved.content,
                              },
                            }
                          : current,
                      );
                    }}
                    preview={sourcePreview}
                    projectId={projectId}
                    worktreeId={worktreeId}
                  />
                </div>
              )}
              {rightTab === "task" && task && (
                <div className="absolute inset-0 overflow-hidden bg-background">
                  <TaskDetailsPanel
                    task={task}
                    activeSessionId={sessionId}
                    onTaskChange={(updated) => onTaskChange?.(updated)}
                    onDone={() => onFocusDone?.()}
                    onReopen={() => onReopenTask?.(task)}
                    onOpenSession={(target) => onOpenConversation?.(target)}
                    onNewSession={() => onNewTaskSession?.(task)}
                  />
                </div>
              )}
              {rightTab === "pr" && pullRequest && (
                <div className="absolute inset-0 overflow-hidden bg-background">
                  <PrPanel pullRequest={pullRequest} />
                </div>
              )}
              {rightTab === "preview" && previewAvailable && (
                <div className="absolute inset-0 overflow-hidden bg-background">
                  <PreviewPanel
                    projectRoot={previewProjectRoot}
                    state={previewPane.state}
                    onClear={previewPane.clear}
                    onOpenUrl={previewPane.open}
                    onReload={previewPane.reload}
                    onSetInput={previewPane.setInput}
                    onSelectTab={previewPane.selectTab}
                    onCloseTab={previewPane.closeTab}
                    placeholderRef={setPreviewPlaceholder}
                  />
                </div>
              )}
            </div>
            {rightTab === "terminal" && <TerminalMobileControls terminalRef={terminalRef} />}
          </div>
          );
        })()}
      </div>
    </>
  );
}
