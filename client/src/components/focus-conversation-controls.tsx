import { useEffect, useState } from "react";
import {
  Activity,
  ArrowRight,
  CheckCircle2,
  Hourglass,
  Pause,
  RotateCcw,
  StepForward,
} from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { formatChord, isMacPlatform } from "@/lib/shortcut-match";
import { truncateWakePreview } from "@/lib/session-runtime-state";
import type { ShortcutBindings } from "../../../shared/shortcuts.ts";
import type { TaskStatus } from "../../../shared/tasks.ts";
import type {
  Monitor,
  QueuedMessage,
  SessionGoal,
  SessionChildSummary,
  SessionSummary,
} from "../api.ts";

interface FocusConversationControlsProps {
  variant: "sidebar" | "desktop";
  navigation?: React.ReactNode;
  bindings: ShortcutBindings | null;
  /*
   * Status of the task this conversation belongs to; `null` when it is not
   * a task's (coordinators, planning sessions), which hides Done.
   */
  taskStatus: TaskStatus | null;
  autoAdvance: boolean;
  onNext: () => void;
  onDone: () => void;
  onReopen: () => void;
  onToggleAutoAdvance: () => void;
  countdown?: {
    scheduledAt: number;
    durationMs: number;
    onStay: () => void;
  } | null;
  /**
   * The current session's parent, or `null`/undefined when this
   * session has no parent (issue #384). When set, the panel
   * renders a single `Parent` row with the parent's clickable
   * truncated title.
   */
  parent?: SessionSummary | null;
  /**
   * The current session's children. When non-empty, the panel
   * renders a `Children` row with one clickable truncated title
   * per child.
   */
  children?: SessionChildSummary[];
  /**
   * Project id of the current session. Required to build the
   * `controller://` anchor for the parent; children summaries
   * already carry their own projectId so the child's anchor is
   * always self-sufficient.
   */
  currentProjectId?: string;
  /**
   * Navigates to another conversation referenced by a
   * `controller://` link. Wires the parent/children clicks to
   * the existing session-switch plumbing (no extra IPC).
   */
  onOpenConversation?: (target: {
    projectId: string;
    worktreeId: string;
    sessionId: string;
  }) => void;
  /**
   * ISO timestamp from the first delayed follow-up's `runAt`, or
   * `null` when no delayed follow-up is queued (issue #339).
   * When set, the panel renders a countdown-style row.
   */
  delayRunAt?: string | null;
  /**
   * Short preview of the first delayed follow-up's text. The delay
   * row renders this alongside the countdown so the user can
   * tell *what* is going to fire (a wake) without having to
   * glance at the queued-messages strip below the chat input.
   * Truncated to ~40 chars upstream (see
   * `truncateWakePreview`) to keep the panel compact.
   */
  delayMessagePreview?: string | null;
  /**
   * Live list of monitors running on the current session. When
   * non-empty, the panel renders a `Monitors` row with
   * one entry per monitor. Details and stop controls open in a dialog.
   */
  monitors?: Monitor[];
  followUps?: QueuedMessage[];
  goal?: SessionGoal | null;
  onCancelFollowUp?: (id: string) => void;
  onStopMonitor?: (id: string) => void;
  onClearGoal?: () => void;
}

const MAX_RELATIONSHIP_TITLE_LENGTH = 40;

/**
 * Truncate a session title for the panel rows. Long titles would
 * otherwise wrap inside the narrow floating panel and steal space
 * from the Next/Done buttons. The "Untitled conversation" fallback
 * mirrors the rest of the client when a session has no `title`.
 */
function truncateTitle(value: string | null | undefined): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return "Untitled conversation";
  if (text.length <= MAX_RELATIONSHIP_TITLE_LENGTH) return text;
  return `${text.slice(0, MAX_RELATIONSHIP_TITLE_LENGTH)}…`;
}

function buildControllerUri(
  projectId: string,
  worktreeId: string,
  sessionId: string
): string {
  return `controller://project/${projectId}/worktree/${worktreeId}/session/${sessionId}`;
}

export function FocusConversationControls({
  variant,
  navigation,
  bindings,
  taskStatus,
  autoAdvance,
  onNext,
  onDone,
  onReopen,
  onToggleAutoAdvance,
  countdown = null,
  parent = null,
  children = [],
  currentProjectId,
  onOpenConversation,
  delayRunAt = null,
  delayMessagePreview = null,
  monitors = [],
  followUps = [],
  goal = null,
  onCancelFollowUp,
  onStopMonitor,
  onClearGoal,
}: FocusConversationControlsProps) {
  const nextChord = formatChord(
    bindings?.focusAdvanceNext ?? "ctrl-n",
    isMacPlatform(),
  );
  const doneChord = formatChord(
    bindings?.focusDone ?? "ctrl-d",
    isMacPlatform(),
  );
  const autoAdvanceChord = formatChord(
    bindings?.focusAutoAdvance ?? "ctrl-t",
    isMacPlatform(),
  );
  const stayChord = formatChord(
    bindings?.focusStay ?? "ctrl-s",
    isMacPlatform(),
  );
  const [now, setNow] = useState(() => Date.now());
  const [detail, setDetail] = useState<
    | { kind: "followUp"; item: QueuedMessage }
    | { kind: "monitor"; item: Monitor }
    | { kind: "goal" }
    | null
  >(null);

  // The delay row (issue #339) needs wall-clock updates independent
  // of the auto-advance countdown, so derive `hasDelay` here (above
  // the ticking effect) and pass it down. The countdown row keeps
  // its 250ms progress-bar cadence; the delay row only needs ~1s
  // granularity, so the same 250ms interval covers both.
  const delayTargetMs = delayRunAt ? Date.parse(delayRunAt) : NaN;
  const hasDelay =
    Number.isFinite(delayTargetMs) &&
    delayTargetMs > now;

  useEffect(() => {
    if (!countdown && !hasDelay) return;
    setNow(Date.now());
    const interval = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(interval);
  }, [countdown?.scheduledAt, hasDelay]);

  const elapsedMs = countdown
    ? Math.max(0, now - countdown.scheduledAt)
    : 0;
  const remainingProgress = countdown
    ? Math.max(0, 1 - elapsedMs / countdown.durationMs)
    : 0;
  const secondsRemaining = countdown
    ? Math.max(0, Math.ceil((countdown.durationMs - elapsedMs) / 1000))
    : 0;

  const delaySecondsRemaining = hasDelay
    ? Math.max(0, Math.ceil((delayTargetMs - now) / 1000))
    : 0;

  // The parent row needs the current session's project id; the
  // children summaries already carry projectId so they're
  // self-sufficient. The parent row is hidden if the project id
  // isn't known yet (e.g. the very first render before
  // SessionView has hydrated) — the URI would be malformed
  // otherwise.
  //
  const parentTargetProjectId =
    currentProjectId && parent?.id ? currentProjectId : null;
  const parentWorktreeId = parent?.worktreeId ?? "";
  const showParentRow =
    Boolean(parent && parent.id) &&
    Boolean(parentTargetProjectId);
  const showChildrenRow =
    Array.isArray(children) && children.length > 0;
  const showRelationships = showParentRow || showChildrenRow;

  const showMonitorRow =
    Array.isArray(monitors) && monitors.length > 0;
  const showRuntime = hasDelay || showMonitorRow || followUps.length > 0 || Boolean(goal);

  const handleOpenTarget = (
    event: React.MouseEvent<HTMLAnchorElement>,
    target: {
      projectId: string;
      worktreeId: string;
      sessionId: string;
    }
  ) => {
    event.preventDefault();
    onOpenConversation?.(target);
  };

  return (
    <div
      data-testid={`focus-conversation-controls-${variant}`}
      className={cn(
        "gap-2 overflow-hidden border-blue-500/20 bg-background/95 backdrop-blur",
        variant === "sidebar"
          ? "relative flex flex-col items-stretch rounded-lg border px-3 py-2 md:hidden"
          : "absolute right-4 top-4 z-20 hidden flex-col items-stretch rounded-lg border px-3 py-2 shadow-lg md:flex",
        variant === "desktop" && navigation && "w-72 max-w-[calc(100%-2rem)] gap-1 border-sidebar-border bg-sidebar px-2 py-1.5",
      )}
    >
      {countdown ? (
        <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <ArrowRight className="h-3.5 w-3.5 shrink-0 text-blue-500" />
          <span className="truncate">Advancing in {secondsRemaining}s</span>
        </div>
      ) : (
        <label
          className={cn(
            "flex shrink-0 items-center gap-2 px-1 text-xs text-muted-foreground",
            "w-full justify-between",
          )}
          title={
            variant === "desktop"
              ? `Toggle auto-advance (${autoAdvanceChord})`
              : undefined
          }
        >
          <span className="flex items-center gap-1.5">
            Auto-advance
            {variant === "desktop" ? <Kbd>{autoAdvanceChord}</Kbd> : null}
          </span>
          <Switch
            checked={autoAdvance}
            onCheckedChange={onToggleAutoAdvance}
            aria-label="Auto advance"
            className="scale-90"
          />
        </label>
      )}
      <div
        className={cn(
          "flex shrink-0 items-center gap-1",
          "w-full justify-end",
        )}
      >
        {countdown ? (
          <button
            type="button"
            onClick={countdown.onStay}
            className="flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-blue-700 transition-colors hover:bg-blue-500/15 hover:text-blue-600 dark:text-blue-300 dark:hover:text-blue-200"
            title={variant === "desktop" ? `Stay (${stayChord})` : undefined}
          >
            <Pause className="h-3.5 w-3.5" />
            Stay
            {variant === "desktop" ? <Kbd>{stayChord}</Kbd> : null}
          </button>
        ) : taskStatus === "done" ? (
          <button
            type="button"
            onClick={onReopen}
            className="flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-blue-700 transition-colors hover:bg-blue-500/15 hover:text-blue-600 dark:text-blue-300 dark:hover:text-blue-200"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Reopen
          </button>
        ) : taskStatus ? (
          <button
            type="button"
            onClick={onDone}
            className="flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-blue-700 transition-colors hover:bg-blue-500/15 hover:text-blue-600 dark:text-blue-300 dark:hover:text-blue-200"
            title={variant === "desktop" ? `Mark task done (${doneChord})` : undefined}
          >
            <CheckCircle2 className="h-3.5 w-3.5" />
            Done
            {variant === "desktop" ? <Kbd>{doneChord}</Kbd> : null}
          </button>
        ) : null}
        {(!countdown || variant === "desktop") ? (
          <button
            type="button"
            onClick={onNext}
            className="flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-blue-700 transition-colors hover:bg-blue-500/15 hover:text-blue-600 dark:text-blue-300 dark:hover:text-blue-200"
            title={variant === "desktop" ? `Next task (${nextChord})` : undefined}
          >
            <StepForward className="h-3.5 w-3.5" />
            Next
            {variant === "desktop" ? <Kbd>{nextChord}</Kbd> : null}
          </button>
        ) : null}
      </div>
      {navigation}
      {showRelationships ? (
        <div
          data-testid={`focus-conversation-relationships-${variant}`}
          className="flex min-w-0 flex-col gap-1 border-t border-blue-500/20 pt-1.5 text-xs text-muted-foreground"
        >
          {showParentRow ? (
            <div
              data-testid="focus-conversation-relationship-parent"
              className="flex min-w-0 flex-col"
            >
              <span className="font-medium uppercase tracking-wide text-[10px] text-muted-foreground/80">
                Parent
              </span>
              <a
                href={buildControllerUri(
                  parentTargetProjectId!,
                  parentWorktreeId,
                  parent!.id
                )}
                onClick={(event) =>
                  handleOpenTarget(event, {
                    projectId: parentTargetProjectId!,
                    worktreeId: parentWorktreeId,
                    sessionId: parent!.id,
                  })
                }
                title={parent?.title ?? "Parent conversation"}
                className="min-w-0 truncate text-xs font-medium text-blue-700 hover:underline dark:text-blue-300"
              >
                {truncateTitle(parent?.title)}
              </a>
            </div>
          ) : null}
          {showChildrenRow ? (
            <div
              data-testid="focus-conversation-relationship-children"
              className="flex min-w-0 flex-col gap-0.5"
            >
              <span className="font-medium uppercase tracking-wide text-[10px] text-muted-foreground/80">
                Children
              </span>
              {children!.map((child) => {
                const childProjectId = child.projectId;
                // Empty projectId on a child means the server's
                // two walks found no project for it (archived
                // between walks — see `server/routes/sessions.ts`).
                // Render the title as plain text so the panel is
                // not missing a row, but don't wire it up as a link.
                if (!childProjectId) {
                  return (
                    <span
                      key={child.id}
                      title={child.title ?? "Child conversation"}
                      className="min-w-0 truncate text-xs text-muted-foreground"
                    >
                      {truncateTitle(child.title)}
                    </span>
                  );
                }
                const childWorktreeId = child.worktreeId ?? "";
                return (
                  <a
                    key={child.id}
                    href={buildControllerUri(
                      childProjectId,
                      childWorktreeId,
                      child.id
                    )}
                    onClick={(event) =>
                      handleOpenTarget(event, {
                        projectId: childProjectId,
                        worktreeId: childWorktreeId,
                        sessionId: child.id,
                      })
                    }
                    title={child.title ?? "Child conversation"}
                    className="min-w-0 truncate text-xs font-medium text-blue-700 hover:underline dark:text-blue-300"
                  >
                    {truncateTitle(child.title)}
                  </a>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}
      {showRuntime ? (
        <div
          data-testid={`focus-conversation-runtime-${variant}`}
          className="flex min-w-0 flex-col gap-1 border-t border-blue-500/20 pt-1.5 text-xs text-muted-foreground"
        >
          {hasDelay && followUps.length === 0 ? (
            <div
              data-testid="focus-conversation-runtime-delay"
              className="flex min-w-0 items-start gap-2"
            >
              <Hourglass className="mt-0.5 h-3.5 w-3.5 shrink-0 text-blue-500" />
              <div className="flex min-w-0 flex-col">
                <span
                  className="truncate"
                  title={delayRunAt ?? undefined}
                >
                  Next run in {delaySecondsRemaining}s
                </span>
                {delayMessagePreview ? (
                  <span
                    data-testid="focus-conversation-runtime-delay-preview"
                    className="min-w-0 truncate text-[11px] italic text-muted-foreground/80"
                    title={delayMessagePreview}
                  >
                    “{truncateWakePreview(delayMessagePreview)}”
                  </span>
                ) : null}
              </div>
            </div>
          ) : null}
          {followUps.length > 0 ? (
            <div className="flex min-w-0 flex-col gap-0.5" data-testid="focus-conversation-follow-ups">
              <span className="text-[10px] font-medium uppercase">Follow-ups ({followUps.length})</span>
              {followUps.map((item) => (
                <button key={item.id} type="button" onClick={() => setDetail({ kind: "followUp", item })}
                  className="min-w-0 truncate text-left text-xs hover:underline" title={item.visibleText || item.text}>
                  <Hourglass className="mr-1 inline h-3 w-3" />{truncateWakePreview(item.visibleText || item.text)}
                </button>
              ))}
            </div>
          ) : null}
          {goal ? (
            <button type="button" onClick={() => setDetail({ kind: "goal" })} className="truncate text-left text-xs hover:underline" data-testid="focus-conversation-goal">
              Goal: {truncateWakePreview(goal.condition)}
            </button>
          ) : null}
          {showMonitorRow ? (
            <div
              data-testid="focus-conversation-runtime-monitors"
              className="flex min-w-0 flex-col gap-0.5"
            >
              <span className="font-medium uppercase tracking-wide text-[10px] text-muted-foreground/80">
                Monitors ({monitors.length})
              </span>
              {monitors.map((monitor) => {
                // Long descriptions / commands would wrap and steal
                // panel width; truncate the description the same way
                // relationship titles are truncated and drop the
                // command to a hover tooltip. The Activity icon
                // signals a live watch — an idle monitor (no lines
                // yet) is still shown so the user knows it's running.
                const description =
                  typeof monitor.description === "string" &&
                  monitor.description.trim()
                    ? monitor.description.trim()
                    : "Unnamed monitor";
                const visible = truncateTitle(description);
                const tooltip = `${monitor.command} (started ${monitor.startedAt})`;
                return (
                  <button
                    key={monitor.id}
                    type="button"
                    onClick={() => setDetail({ kind: "monitor", item: monitor })}
                    title={tooltip}
                    className="flex min-w-0 items-center gap-1.5 text-left text-xs text-muted-foreground hover:underline"
                  >
                    <Activity className="h-3 w-3 shrink-0 text-blue-500" />
                    <span className="min-w-0 truncate">{visible}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}
      <Dialog
        open={detail !== null}
        onOpenChange={(open) => { if (!open) setDetail(null); }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {detail?.kind === "monitor" ? "Monitor" : detail?.kind === "goal" ? "Goal" : "Follow-up"}
            </DialogTitle>
            <DialogDescription>
              {detail?.kind === "monitor" ? detail.item.description : detail?.kind === "goal" ? "Active completion condition" : "Queued agent turn"}
            </DialogDescription>
          </DialogHeader>
          {detail?.kind === "followUp" ? (
            <div className="space-y-2 text-sm">
              <p className="whitespace-pre-wrap break-words">{detail.item.visibleText || detail.item.text}</p>
              <p>Source: {detail.item.origin ?? "legacy follow-up"}</p>
              <p>Queued: {new Date(detail.item.createdAt).toLocaleString()}</p>
              <p>Trigger: {detail.item.runAt ? new Date(detail.item.runAt).toLocaleString() : "After the current turn"}</p>
            </div>
          ) : null}
          {detail?.kind === "monitor" ? (
            <div className="space-y-2 text-sm">
              <p className="whitespace-pre-wrap break-all font-mono">{detail.item.command}</p>
              <p>Source: monitor · Started: {new Date(detail.item.startedAt).toLocaleString()}</p>
              <p>Trigger: {detail.item.onLinePattern ? `Matching lines: ${detail.item.onLinePattern}` : "Output lines"}</p>
              {detail.item.deadlineAt ? <p>Stops: {new Date(detail.item.deadlineAt).toLocaleString()}</p> : null}
            </div>
          ) : null}
          {detail?.kind === "goal" && goal ? (
            <div className="space-y-2 text-sm">
              <p className="whitespace-pre-wrap break-words">{goal.condition}</p>
              <p>Set: {new Date(goal.setAt).toLocaleString()} · Evaluated: {goal.turnsEvaluated} turns</p>
              {goal.maxTurns ? <p>Maximum: {goal.maxTurns} turns</p> : null}
              {goal.expiresAt ? <p>Expires: {new Date(goal.expiresAt).toLocaleString()}</p> : null}
              {goal.lastReason ? <p>Last result: {goal.lastReason}</p> : null}
            </div>
          ) : null}
          <DialogFooter>
            {detail?.kind === "followUp" && onCancelFollowUp ? (
              <Button variant="destructive" onClick={() => { onCancelFollowUp(detail.item.id); setDetail(null); }}>Cancel follow-up</Button>
            ) : null}
            {detail?.kind === "monitor" && onStopMonitor ? (
              <Button variant="destructive" onClick={() => { onStopMonitor(detail.item.id); setDetail(null); }}>Stop monitor</Button>
            ) : null}
            {detail?.kind === "goal" && onClearGoal ? (
              <Button variant="destructive" onClick={() => { onClearGoal(); setDetail(null); }}>Clear goal</Button>
            ) : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {countdown ? (
        <div className="absolute inset-x-0 bottom-0 h-0.5 bg-muted">
          <div
            className="h-full bg-blue-500 transition-[width] duration-200 ease-linear"
            style={{ width: `${remainingProgress * 100}%` }}
          />
        </div>
      ) : null}
    </div>
  );
}
