import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { lock } from "proper-lockfile";
import {
  assertSafeId,
  ensureOrchestratorHome,
  sessionQueueFile,
  sessionQueuesDir,
} from "./paths.js";

/*
 * Per-session message queue. Messages typed while an agent is streaming are
 * enqueued here and replayed one-at-a-time once the active run completes
 * cleanly. The queue is the durable source of truth (it survives reloads and
 * server restarts); the client drives advancement because runs are
 * client-initiated SSE connections (see issue #113).
 */

export interface QueuedMessage {
  id: string;
  submissionId?: string;
  /** Only the run lease owner may advance or settle a claimed turn. */
  claim?: "selected" | "dispatching";
  verification?: { taskId: string; attempt: string; notify: boolean; failure?: { id: string; text: string } };
  /** Backoff for a retryable pre-start provider conflict. */
  retryAfter?: string;
  /** Origin of the queued turn. Missing on entries written before this field existed. */
  origin?: "user" | "wake" | "goal" | "send" | "monitor" | "task";
  /** Message handed to the agent (skill block already prepended server-side). */
  text: string;
  /** Transcript echo, e.g. `[/skill: name] <text>`. */
  visibleText: string;
  provider: string;
  model: string;
  reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh";
  serviceTier?: "fast";
  mode: "default" | "plan";
  attachmentIds: string[];
  skillName?: string;
  /**
   * File/directory mentions from the composer's `@` picker (issue #312).
   * The orchestrator snapshots the chip stack at enqueue time and the
   * queue-replay effect re-sends it on the next turn so the resolved
   * mention block in the prompt matches what the user typed.
   */
  mentions?: { path: string; type: "file" | "directory" }[];
  /**
   * Line-range selection chips from the diff-selection gesture
   * (issue #416). Same snapshot semantics as `mentions`: the queue
   * carries the chip stack across run boundaries so a turn that
   * was queued mid-edit can replay the user's selection on the
   * next run, keeping the resolved prompt byte-identical to the
   * user's intent. Each chip is `{ path, ranges, preview }`.
   */
  selections?: {
    path: string;
    ranges: { start: number; end: number }[];
    preview: string;
  }[];
  /**
   * Optional ISO timestamp for deferred wakeups (issue #339). When set, the
   * message is not dequeued for the agent until the wall clock passes it —
   * the wakes consumer (registered on the shared wakeup loop in
   * `scheduler.ts`) calls `advanceSessionQueue` once the delay has elapsed,
   * while ready messages behind it can run in the meantime. Items
   * without `runAt` keep their existing "process as soon as a turn finishes"
   * behavior.
   */
  runAt?: string;
  createdAt: string;
}

/** Fields the caller supplies; `id` and `createdAt` are assigned on enqueue. */
export type QueuedMessageInput = Omit<QueuedMessage, "id" | "createdAt" | "claim">;
export type QueuePauseReason = "cancelled" | "user_input";

export interface SessionQueueTransaction {
  list(): Promise<QueuedMessage[]>;
  hasSubmission(id: string): Promise<boolean>;
  enqueue(input: QueuedMessageInput): Promise<QueuedMessage>;
  clearPause(): Promise<void>;
  clear(): Promise<void>;
}

/** Run a lifecycle operation under the lock used by every queue mutation. */
export function withSessionQueueTransaction<T>(
  sessionId: string,
  run: (queue: SessionQueueTransaction) => Promise<T>
): Promise<T> {
  return withLock(sessionId, () =>
    run({
      list: () => readQueue(sessionId),
      hasSubmission: async (id) => {
        if ((await readQueue(sessionId)).some((item) => item.submissionId === id)) return true;
        try {
          const receipts = await fs.readFile(receiptFile(sessionId), "utf8");
          return receipts.split("\n").includes(id);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw error;
        }
      },
      enqueue: (input) => enqueueUnlocked(sessionId, input),
      clearPause: () => clearQueuePauseUnlocked(sessionId),
      clear: () => clearQueueUnlocked(sessionId),
    })
  );
}

/** Append a message to the end of a session's queue and return the stored item. */
export async function enqueue(
  sessionId: string,
  input: QueuedMessageInput
): Promise<QueuedMessage> {
  return withLock(sessionId, () => enqueueUnlocked(sessionId, input));
}

/** One durable entry per workflow transition. */
export async function enqueueOnce(sessionId: string, id: string, input: QueuedMessageInput): Promise<void> {
  await withLock(sessionId, async () => {
    const queue = await readQueue(sessionId);
    if (queue.some((message) => message.id === id)) return;
    await writeQueue(sessionId, [...queue, { ...input, id, createdAt: new Date().toISOString() }]);
  });
}

async function enqueueUnlocked(
  sessionId: string,
  input: QueuedMessageInput
): Promise<QueuedMessage> {
  const queue = await readQueue(sessionId);
  const message: QueuedMessage = {
    ...input,
    id: randomUUID(),
    createdAt: new Date().toISOString(),
  };
  queue.push(message);
  await writeQueue(sessionId, queue);
  return message;
}

/** Return the session's queued messages in order (empty if none). */
export async function listQueue(sessionId: string): Promise<QueuedMessage[]> {
  return readQueue(sessionId);
}

/** Persist an intentional stop so every server leaves this queue alone. */
export function pauseQueue(sessionId: string, reason: QueuePauseReason): Promise<void> {
  return withLock(sessionId, () => fs.writeFile(queuePauseFile(sessionId), reason));
}

export function clearQueuePause(sessionId: string): Promise<void> {
  return withLock(sessionId, () => clearQueuePauseUnlocked(sessionId));
}

export function getQueuePause(sessionId: string): Promise<QueuePauseReason | null> {
  return withLock(sessionId, () => readQueuePause(sessionId));
}

/** Remove a queued message by id. Returns true if an item was removed. */
export async function removeFromQueue(
  sessionId: string,
  messageId: string,
  options: { acknowledge?: boolean } = {}
): Promise<boolean> {
  return withLock(sessionId, async () => {
    const queue = await readQueue(sessionId);
    const index = queue.findIndex((message) => message.id === messageId);
    if (index === -1 || (queue[index].claim && !options.acknowledge)) return false;
    await rememberSubmission(sessionId, queue[index]);
    queue.splice(index, 1);
    await writeQueue(sessionId, queue);
    return true;
  });
}

export interface QueuedMessageResolution<T> {
  message: QueuedMessage | null;
  result?: T;
  removed: boolean;
}

/*
 * Resolve ownership of one queued message while holding the same per-session
 * lock used by dequeueFirst. The async resolver may perform the native steer;
 * queue advancement cannot dequeue the item until the resolver decides
 * whether ownership transferred successfully.
 */
export async function resolveQueuedMessage<T>(
  sessionId: string,
  messageId: string,
  resolve: (message: QueuedMessage) => Promise<{ result: T; remove: boolean }>
): Promise<QueuedMessageResolution<T>> {
  return withLock(sessionId, async () => {
    const queue = await readQueue(sessionId);
    const index = queue.findIndex((message) => message.id === messageId);
    if (index === -1 || queue[index].claim) {
      return { message: null, removed: false };
    }

    const message = queue[index];
    const resolution = await resolve(message);
    if (resolution.remove) {
      await rememberSubmission(sessionId, message);
      queue.splice(index, 1);
      await writeQueue(sessionId, queue);
    }
    return {
      message,
      result: resolution.result,
      removed: resolution.remove,
    };
  });
}

/** Whether a queued message can start at the current wall-clock time. */
export function isQueuedMessageReady(message: QueuedMessage, now = Date.now()): boolean {
  if (message.verification?.failure) return false;
  if (message.origin === "goal") return false;
  if (message.origin === "wake" && !message.runAt) return false;
  return !message.runAt || Date.parse(message.runAt) <= now;
}

/** Claim under the cross-process run lease. A previous owner's selection
 * is safe to resume, but a handoff must be reconciled without replay.
 * Verification has its own durable settlement and retry protocol. */
export async function dequeueFirst(
  sessionId: string,
  options: { claim?: boolean; onSelected?: (message: QueuedMessage) => void } = {}
): Promise<QueuedMessage | null> {
  return withLock(sessionId, async () => {
    if (await readQueuePause(sessionId)) return null;
    const queue = await readQueue(sessionId);
    const first = firstReadyQueuedMessage(queue);
    if (!first) return null;
    if (options.claim) {
      if (!first.verification && !first.claim) {
        first.claim = "selected";
        await writeQueue(sessionId, queue);
      }
    } else {
      if (first.claim) return null;
      await rememberSubmission(sessionId, first);
      queue.splice(queue.indexOf(first), 1);
      await writeQueue(sessionId, queue);
    }
    options.onSelected?.(first);
    return first;
  });
}

/** Last durable write before calling a provider that may accept the turn. */
export function beginQueuedDispatch(sessionId: string, messageId: string): Promise<void> {
  return withLock(sessionId, async () => {
    const queue = await readQueue(sessionId);
    const message = queue.find(item => item.id === messageId);
    if (message?.claim !== "selected") throw new Error("Queued turn lost its selection");
    message.claim = "dispatching";
    await writeQueue(sessionId, queue);
  });
}

/* Human messages and deliberate sends retain precedence over automation,
 * with FIFO within each group. Backoff holds the selected item's position
 * within that order while the previous provider owner is exiting. */
export function nextQueuedMessage(queue: QueuedMessage[], now = Date.now()): QueuedMessage | null {
  const claimed = queue.find(message => message.claim);
  if (claimed) return claimed;
  const messaging = queue.find(message =>
    (message.origin == null || message.origin === "user" || message.origin === "send") &&
    isQueuedMessageReady(message, now));
  return messaging ?? queue.find(message => isQueuedMessageReady(message, now)) ?? null;
}

export function firstReadyQueuedMessage(queue: QueuedMessage[], now = Date.now()): QueuedMessage | null {
  const first = nextQueuedMessage(queue, now);
  return first && (!first.retryAfter || Date.parse(first.retryAfter) <= now) ? first : null;
}

/* Keep failed work in position without blocking other messages. Only a
 * retry of this exact failure may release it, even across server restarts. */
export function setVerificationFailure(
  sessionId: string, messageId: string, failure: { id: string; text: string } | { retry: string },
): Promise<boolean> {
  return withLock(sessionId, async () => {
    const queue = await readQueue(sessionId);
    const message = queue.find(item => item.id === messageId);
    if (!message?.verification) return false;
    if ("retry" in failure) {
      if (message.verification.failure?.id !== failure.retry) return false;
      delete message.verification.failure;
    } else {
      message.verification.failure = failure;
    }
    delete message.retryAfter;
    await writeQueue(sessionId, queue);
    return true;
  });
}

export function deferQueuedMessage(sessionId: string, messageId: string, retryAfter: string): Promise<void> {
  return withLock(sessionId, async () => {
    const queue = await readQueue(sessionId);
    const message = queue.find(message => message.id === messageId);
    if (!message) throw new Error(`Queued message ${messageId} disappeared before retry`);
    delete message.claim;
    message.retryAfter = retryAfter;
    await writeQueue(sessionId, queue);
  });
}

/** Delete a session's queue file entirely (e.g. when the session is archived). */
export async function clearQueue(sessionId: string): Promise<void> {
  await withLock(sessionId, () => clearQueueUnlocked(sessionId));
}

async function clearQueueUnlocked(sessionId: string): Promise<void> {
  await Promise.all([
    fs.rm(sessionQueueFile(sessionId), { force: true }),
    fs.rm(receiptFile(sessionId), { force: true }),
    clearQueuePauseUnlocked(sessionId),
  ]);
}

// While queued, the item itself is the receipt. Under the same session
// lock, record its opaque ID before removal so a disconnected client can
// retry even during provider startup or after a server restart.
function receiptFile(sessionId: string): string {
  return sessionQueueFile(sessionId) + ".receipts";
}

async function rememberSubmission(sessionId: string, message: QueuedMessage): Promise<void> {
  if (message.submissionId) {
    await fs.appendFile(receiptFile(sessionId), message.submissionId + "\n");
  }
}

function queuePauseFile(sessionId: string): string {
  assertSafeId(sessionId, "session");
  return path.join(sessionQueuesDir(), `${sessionId}.pause`);
}

async function readQueuePause(sessionId: string): Promise<QueuePauseReason | null> {
  try {
    const reason = await fs.readFile(queuePauseFile(sessionId), "utf-8");
    if (reason === "cancelled" || reason === "user_input") return reason;
    throw new Error(`Invalid queue pause reason for ${sessionId}: ${reason}`);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

async function clearQueuePauseUnlocked(sessionId: string): Promise<void> {
  await fs.rm(queuePauseFile(sessionId), { force: true });
}

async function readQueue(sessionId: string): Promise<QueuedMessage[]> {
  try {
    const content = await fs.readFile(sessionQueueFile(sessionId), "utf-8");
    const parsed = JSON.parse(content) as unknown;
    return Array.isArray(parsed) ? (parsed as QueuedMessage[]) : [];
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
}

async function writeQueue(
  sessionId: string,
  queue: QueuedMessage[]
): Promise<void> {
  await ensureOrchestratorHome();
  await fs.mkdir(sessionQueuesDir(), { recursive: true });
  const target = sessionQueueFile(sessionId);
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(queue, null, 2));
    await fs.rename(temporary, target);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

/*
 * Serialize read-modify-write operations across every server using this home.
 */
const locks = new Map<string, Promise<unknown>>();

function withLock<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
  assertSafeId(sessionId, "session");
  const previous = locks.get(sessionId) ?? Promise.resolve();
  const next = previous.then(async () => {
    await ensureOrchestratorHome();
    await fs.mkdir(sessionQueuesDir(), { recursive: true });
    const lockfilePath = path.join(await fs.realpath(sessionQueuesDir()), `${sessionId}.lock`);
    const release = await lock(lockfilePath, {
      lockfilePath,
      realpath: false,
      stale: 30_000,
      update: 5_000,
      retries: { retries: 50, minTimeout: 20, maxTimeout: 100 },
      onCompromised: (error) => {
        console.error(`Queue lock lost for ${sessionId}:`, error);
        process.exit(1);
      },
    });
    try {
      return await run();
    } finally {
      await release();
    }
  });
  locks.set(
    sessionId,
    next.then(
      () => undefined,
      () => undefined
    )
  );
  return next;
}
