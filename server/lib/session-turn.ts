import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { sharedParseSkillMarker } from "../../shared/events-dedupe.js";
import { emitProjectEvent, emitSessionAdded } from "./events.js";
import { getProject } from "./projects.js";
import {
  beginQueuedDispatch,
  clearQueuePause,
  removeFromQueue,
  type QueuedMessage,
} from "./session-queue.js";
import { markSessionActive } from "./session-runtime.js";
import { appendEvent, saveSession, type SessionState } from "./sessions.js";
import { recordTaskSessionTurn } from "./task-sessions.js";
import type { coordinatorTurn } from "./voice-replies.js";
import type { Worktree } from "./worktrees.js";

/*
 * Execution state for one agent turn, independent of the transport that
 * carries it (issue #563). The composer's SSE request, the headless start
 * endpoint and queue replays all build one of these explicitly instead of
 * keying queue bookkeeping off the identity of an Express request.
 */

export interface QueuedTurn {
  sessionId: string;
  message: QueuedMessage;
  reply?: ReturnType<typeof coordinatorTurn>;
}

export interface VerificationTurn {
  message: QueuedMessage;
  text?: string;
  finalized?: boolean;
}

export interface TurnContext {
  /*
   * A client is attached to the stream (the composer's SSE request). An
   * attached client needs an addressable transcript even when startup
   * fails; headless starts reject the launch instead.
   */
  readonly attached: boolean;
  /* Explicit origin survives queue acknowledgement. Internal starts with
   * no origin still use the historical user fallback in the transcript. */
  readonly origin: QueuedMessage["origin"];
  /* The queued message this turn replays. Cleared once dispatch is acknowledged. */
  queued?: QueuedTurn;
  /* A task-verification turn; never also `queued`. */
  readonly verification?: VerificationTurn;
}

export function attachedTurn(): TurnContext {
  return { attached: true, origin: "user" };
}

export function headlessTurn(
  source: { queued?: QueuedTurn; verification?: VerificationTurn; origin?: "user" } = {},
): TurnContext {
  const origin = source.verification?.message.origin ?? source.queued?.message.origin ?? source.origin;
  return { attached: false, ...source, origin };
}

/* A verification turn that only produces a notification for the task owner. */
export function turnNotification(turn: TurnContext): VerificationTurn | undefined {
  return turn.verification?.message.verification?.notify ? turn.verification : undefined;
}

export function turnSubmissionId(turn: TurnContext): string | undefined {
  const message = turn.queued?.message;
  return message?.origin === "user" ? message.submissionId : undefined;
}

export function turnOrigin(turn: TurnContext): NonNullable<QueuedMessage["origin"]> {
  return turn.origin ?? "user";
}

export async function beginTurnDispatch(turn: TurnContext): Promise<void> {
  const queued = turn.queued;
  if (queued) await beginQueuedDispatch(queued.sessionId, queued.message.id);
}

export async function acknowledgeTurnDispatch(turn: TurnContext): Promise<void> {
  const queued = turn.queued;
  if (!queued) return;
  await removeFromQueue(queued.sessionId, queued.message.id, { acknowledge: true });
  turn.queued = undefined;
}

export interface SessionStartSetup {
  turn: TurnContext;
  projectId: string;
  worktree: Worktree;
  provider: string;
  /* What the transcript records as the user's message. */
  historyText: string;
  /* Public attachment metadata recorded with the user's message. */
  attachments: unknown[];
  /* Set when the turn continues an existing Controller session. */
  controllerSessionId?: string;
  /* The first turn of a branched session, which has no provider thread yet. */
  branchedFirstTurn?: boolean;
  requestedTaskId?: string;
  /* Session-file fields. Only a brand-new session takes title and parent. */
  record: {
    title: string;
    parentId?: string;
    model?: string;
    reasoningEffort?: SessionState["reasoningEffort"];
    serviceTier?: SessionState["serviceTier"];
    mode: SessionState["mode"];
    agentInactivityTimeoutMs?: number;
  };
  isCoordinator: (sessionId: string) => boolean;
  /* Late-bound: CLI adapters spawn the child after building this. */
  child?: () => ChildProcess | undefined;
  commentLaunch?: () => { bind(sessionId: string): void } | undefined;
}

export interface SessionStartOptions {
  providerThreadId?: string;
  unstarted?: true;
}

/*
 * The one persistence operation for a turn's start, shared by every
 * provider adapter. Registers the runtime, records the user message once,
 * merges the session file, keeps the task board in step and notifies other
 * clients. Session-file merging lives in `saveSession`: a resumed session
 * keeps its title (including a cleared one), parent, thread id and
 * inactivity override.
 */
export function createSessionStartPersistence(setup: SessionStartSetup) {
  const { turn, projectId, worktree, provider, historyText } = setup;
  let userMessageTimestamp: string | undefined;

  async function persist(sessionId: string, options: SessionStartOptions = {}): Promise<void> {
    if (setup.controllerSessionId) await clearQueuePause(sessionId);
    markSessionActive(sessionId, {
      submissionId: turnSubmissionId(turn),
      provider,
      child: setup.child?.(),
      metadata: { projectId, worktreeId: worktree.id, isCoordinator: setup.isCoordinator(sessionId) },
    });
    // Always write a user_message event so attachments persist for reloaded
    // sessions. Some providers (e.g. Anita) also write their own user_message
    // event with empty attachments; the GET /events endpoint collapses
    // consecutive duplicates with the same text.
    if (!userMessageTimestamp && !turnNotification(turn)) {
      const skillMarker = sharedParseSkillMarker(historyText);
      const timestamp = new Date().toISOString();
      await appendEvent(worktree.path, sessionId, {
        id: randomUUID(),
        sessionId,
        timestamp,
        type: "user_message",
        data: {
          origin: turnOrigin(turn),
          text: historyText,
          submissionId: turnSubmissionId(turn),
          ...(skillMarker ? { skillName: skillMarker.skillName } : {}),
          attachments: setup.attachments,
        },
      });
      userMessageTimestamp = timestamp;
    }

    // A startup rejection can record the submitted message without ever
    // creating a provider thread. Keep the unstarted session for retry.
    if (setup.branchedFirstTurn && !options.providerThreadId) return;

    const { record } = setup;
    const now = new Date().toISOString();
    const { existing, title } = await saveSession(worktree.path, {
      id: sessionId,
      title: record.title,
      workingDirectory: worktree.path,
      worktreeId: worktree.id,
      model: record.model,
      reasoningEffort: record.reasoningEffort,
      serviceTier: record.serviceTier,
      provider,
      mode: record.mode,
      messages: [],
      parentId: record.parentId,
      createdAt: now,
      lastActiveAt: now,
      unstarted: options.unstarted,
      providerThreadId: options.providerThreadId,
      status: "active",
      agentInactivityTimeoutMs: record.agentInactivityTimeoutMs,
    });
    try {
      await recordTaskSessionTurn({
        projectId,
        worktree,
        sessionId,
        isNewSession: !existing,
        requestedTaskId: setup.requestedTaskId,
        parentSessionId: existing?.parentId ?? record.parentId,
        title,
        firstMessage: historyText,
      });
    } catch (error) {
      // Task bookkeeping must not fail the user's turn; log enough to repair by hand.
      console.error(
        `[tasks] Failed to record turn (session=${sessionId}, worktree=${worktree.id}, task=${setup.requestedTaskId ?? "-"}):`,
        error
      );
    }
    setup.commentLaunch?.()?.bind(sessionId);
    // Other clients add a brand-new session to their sidebar without polling
    // (issue #210); a coordinator that switched provider refreshes its card.
    if (!existing) {
      emitSessionAdded(projectId, worktree.id, sessionId);
    } else if (existing.provider !== provider && (await getProject(projectId))?.coordinatorSessionId === sessionId) {
      emitProjectEvent({ type: "coordinator_activity", projectId });
    }
  }

  return {
    get userMessageWritten() {
      return !!userMessageTimestamp;
    },
    get userMessageTimestamp() {
      return userMessageTimestamp;
    },
    persist,
  };
}
