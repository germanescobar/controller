import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  getAgentProvider,
  resolveAgentCommand,
  type AgentStreamEvent,
  type AgentStreamParseResult,
  type AgentAttachment,
  type AgentUserInputQuestion,
  type ClaudeApprovalDecision,
} from "./agents.js";
import { approvalFingerprint, codexApprovalGrants, type CodexApprovalGrants } from "./codex-approval-grants.js";
import { childProcessEnv } from "./shell-env.js";
import {
  DEFAULT_AUTO_APPROVE,
  codexAppServerApprovalConfig,
} from "./auto-approve.js";

/* Version reported to Codex in `clientInfo`. Read from the nearest ancestor
 * package.json so it stays in sync with the build: this module lives at
 * `server/lib/` in dev and `dist/server/lib/` when packaged, and the canonical
 * package.json is an ancestor directory in both layouts. Falls back to "0.0.0"
 * when it cannot be located. */
function readAppVersion(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const candidate = path.join(dir, "package.json");
    if (existsSync(candidate)) {
      try {
        const pkg = JSON.parse(readFileSync(candidate, "utf-8")) as { version?: string };
        if (typeof pkg.version === "string") return pkg.version;
      } catch {
        /* Malformed package.json — keep walking up to a valid one. */
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return "0.0.0";
    dir = parent;
  }
}

const APP_VERSION = readAppVersion();

type JsonRpcId = string | number;

interface JsonRpcMessage {
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { message?: string } | string;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/* The slice of a spawned app-server process the manager depends on.
 * `ChildProcessWithoutNullStreams` satisfies it; tests supply a fake. */
export interface AppServerChild {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "close", listener: () => void): this;
  kill(): boolean;
}

export type SpawnAppServer = (env: Record<string, string>) => Promise<AppServerChild>;

/* Per-call JSON-RPC timeouts (issue #467). Without them an app-server that
 * never answers leaves the caller — and the queued turn behind it — waiting
 * forever. `initialize` should answer almost immediately; `turn/start` gets
 * more room because the server may load thread state before acknowledging.
 * The turn itself streams via notifications and is not bounded by these. */
export const INITIALIZE_TIMEOUT_MS = 30_000;
export const TURN_START_TIMEOUT_MS = 120_000;
export const DEFAULT_CALL_TIMEOUT_MS = 60_000;

export interface CallTimeouts {
  initializeMs: number;
  turnStartMs: number;
  defaultMs: number;
}

const DEFAULT_CALL_TIMEOUTS: CallTimeouts = {
  initializeMs: INITIALIZE_TIMEOUT_MS,
  turnStartMs: TURN_START_TIMEOUT_MS,
  defaultMs: DEFAULT_CALL_TIMEOUT_MS,
};

export interface CodexAppServerManagerOptions {
  spawnAppServer?: SpawnAppServer;
  timeouts?: CallTimeouts;
  writerRetryMs?: number;
  approvalGrants?: CodexApprovalGrants;
}

interface PendingUserInputRequest {
  requestId: JsonRpcId;
  itemId: string;
  questions: AgentUserInputQuestion[];
}

/**
 * A tool approval the app-server is blocked on, awaiting the user's decision.
 * `jsonRpcId` is the id of the server→client request we must answer; `kind`
 * selects which decision enum the answer maps onto.
 */
interface PendingApproval {
  jsonRpcId: JsonRpcId;
  kind: "command" | "fileChange";
  fingerprint?: string;
  submitting?: boolean;
}

interface SessionRuntime {
  sessionId: string;
  threadId: string;
  cwd: string;
  mode: "default" | "plan";
  startedEmitted: boolean;
  turnInProgress: boolean;
  approvalGrants: Set<string>;
  env: Record<string, string>;
  currentTurnId?: string;
  listeners: Set<(event: AgentStreamEvent) => void>;
  pendingUserInput?: PendingUserInputRequest;
  /** Tool approvals awaiting a decision, keyed by the id we expose to clients. */
  pendingApprovals: Map<string, PendingApproval>;
  parseEvent: (line: string) => AgentStreamParseResult;
  currentTurn?: {
    resolve: () => void;
    reject: (error: Error) => void;
  };
}

class JsonRpcStreamParser {
  private buffer = "";

  push(chunk: string): JsonRpcMessage[] {
    this.buffer += chunk;
    const messages: JsonRpcMessage[] = [];

    while (true) {
      const newlineIndex = this.buffer.indexOf("\n");
      if (newlineIndex === -1) break;

      const payload = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (!payload) continue;

      try {
        messages.push(JSON.parse(payload) as JsonRpcMessage);
      } catch {
        // Ignore malformed payloads and keep the stream alive.
      }
    }

    return messages;
  }
}

export interface StartPlanTurnOptions {
  message: string;
  cwd: string;
  env: Record<string, string>;
  attachments?: AgentAttachment[];
  model?: string;
  reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh";
  serviceTier?: "fast" | "flex";
  resumeSessionId?: string;
  mode?: "default" | "plan";
  /** When false, Codex asks for approval on every command and file change. */
  autoApprove?: boolean;
}

interface CodexModelListItem {
  id: string;
  model: string;
  displayName: string;
  hidden: boolean;
  defaultReasoningEffort: "none" | "minimal" | "low" | "medium" | "high" | "xhigh";
  additionalSpeedTiers?: string[];
  isDefault: boolean;
}

interface CollaborationModePayload {
  mode: "default" | "plan";
  settings?: {
    model: string;
    reasoning_effort: StartPlanTurnOptions["reasoningEffort"] | null;
    developer_instructions: string | null;
  };
}

function firstParsedEvent(result: AgentStreamParseResult): AgentStreamEvent | null {
  return Array.isArray(result) ? result[0] ?? null : result;
}

export class CodexWriterConflictError extends Error {}

export class CodexAppServerManager {
  private child: AppServerChild | null = null;
  private parser = new JsonRpcStreamParser();
  private nextRequestId = 1;
  private pendingCalls = new Map<JsonRpcId, PendingCall>();
  private sessions = new Map<string, SessionRuntime>();
  private initializePromise: Promise<void> | null = null;
  private readonly codexProvider = getAgentProvider("codex");
  private readonly spawnAppServer: SpawnAppServer;
  private readonly timeouts: CallTimeouts;
  private readonly writerRetryMs: number;
  private readonly approvalGrants: CodexApprovalGrants;

  constructor(options: CodexAppServerManagerOptions = {}) {
    this.spawnAppServer = options.spawnAppServer ?? spawnCodexAppServer;
    this.timeouts = options.timeouts ?? DEFAULT_CALL_TIMEOUTS;
    this.writerRetryMs = options.writerRetryMs ?? 30_000;
    this.approvalGrants = options.approvalGrants ?? codexApprovalGrants;
  }

  /** Stop the process and clear its thread state when the manager is disposed. */
  shutdown(): void {
    this.resetChild(new Error("Codex app-server shut down"));
  }

  async startPlanTurn(
    options: StartPlanTurnOptions,
    listener: (event: AgentStreamEvent) => void
  ): Promise<{ sessionId: string; done: Promise<void> }> {
    if (!this.codexProvider) {
      throw new Error("Codex provider is not available");
    }

    await this.ensureStarted(options.env);

    let runtime = options.resumeSessionId
      ? this.sessions.get(options.resumeSessionId)
      : undefined;

    if (!runtime) {
      runtime = options.resumeSessionId
        ? await this.resumeSession(options)
        : await this.createSession(options);
    }

    const grants = await this.approvalGrants.load(runtime.threadId);
    if (runtime.turnInProgress) {
      throw new Error("A Codex turn is already in progress for this session");
    }

    runtime.approvalGrants = grants;
    runtime.env = options.env;
    runtime.cwd = options.cwd;
    runtime.mode = options.mode ?? "plan";
    // `run.started` is a turn-level event in our UI/persistence layer, so we
    // need to re-emit it for every follow-up turn on an existing thread.
    runtime.startedEmitted = false;
    runtime.turnInProgress = true;
    runtime.pendingUserInput = undefined;
    runtime.listeners.add(listener);

    const done = new Promise<void>((resolve, reject) => {
      runtime.currentTurn = { resolve, reject };
    });
    // Some start failures are delivered both as a run.failed event and as a
    // rejected turn/start call. Attach a handler immediately so the local
    // rejection never escapes before the route can observe the turn result.
    done.catch(() => {});

    this.emitStarted(runtime, options.model ?? "");

    try {
      const serviceTier = options.serviceTier === "fast" ? "fast" : null;
      const approval = codexAppServerApprovalConfig(
        options.autoApprove ?? DEFAULT_AUTO_APPROVE
      );
      const turnResult = await this.call("turn/start", {
        threadId: runtime.threadId,
        input: buildCodexInput(options.message, options.attachments ?? []),
        cwd: options.cwd,
        approvalPolicy: approval.approvalPolicy,
        sandboxPolicy: approval.sandboxPolicy,
        model: options.model ?? null,
        serviceTier,
        effort: options.reasoningEffort ?? null,
        summary: null,
        collaborationMode: this.getCollaborationModePayload(options),
      }) as { turn?: { id?: string } } | null;
      runtime.currentTurnId = turnResult?.turn?.id;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.emit(runtime, {
        type: "run.failed",
        sessionId: runtime.threadId,
        error: message,
        timestamp: new Date().toISOString(),
      });
      throw error;
    }

    return { sessionId: runtime.sessionId, done };
  }

  async stopSession(sessionId: string): Promise<void> {
    const runtime = this.sessions.get(sessionId);
    if (!runtime?.turnInProgress) {
      throw new Error("No active turn for this session");
    }
    if (!runtime.currentTurnId) {
      throw new Error("Turn ID not yet available");
    }
    await this.call("turn/interrupt", {
      threadId: runtime.threadId,
      turnId: runtime.currentTurnId,
    });
  }

  async steerSession(sessionId: string, message: string): Promise<"steered" | "turn-ended"> {
    const runtime = this.sessions.get(sessionId);
    if (!runtime?.turnInProgress) {
      return "turn-ended";
    }
    if (!runtime.currentTurnId) {
      throw new Error("Turn ID not yet available");
    }
    try {
      await this.call("turn/steer", {
        threadId: runtime.threadId,
        input: [{ type: "text", text: message, text_elements: [] }],
        expectedTurnId: runtime.currentTurnId,
      });
      return "steered";
    } catch (error) {
      // A terminal notification can arrive while turn/steer is in flight.
      // Once that happens the app-server no longer owns the message, so let
      // the route preserve it as a follow-up. Other failures are genuine and
      // must remain visible to the composer without claiming delivery.
      if (!runtime.turnInProgress) return "turn-ended";
      throw error;
    }
  }

  async submitUserInput(
    sessionId: string,
    answers: Record<string, string | string[]>
  ): Promise<void> {
    const runtime = this.sessions.get(sessionId);
    if (!runtime?.pendingUserInput) {
      throw new Error("This session is not waiting for user input");
    }

    const request = runtime.pendingUserInput;
    runtime.pendingUserInput = undefined;

    const normalizedAnswers = Object.fromEntries(
      Object.entries(answers).map(([questionId, value]) => [
        questionId,
        { answers: Array.isArray(value) ? value : [value] },
      ])
    );

    this.sendResponse(request.requestId, {
      answers: normalizedAnswers,
    });
  }

  /**
   * Answer a pending tool approval on the live app-server. Maps the user's
   * decision onto the per-kind decision enum and resolves the original
   * server→client request. Throws if no matching approval is pending.
   */
  async submitApproval(
    sessionId: string,
    requestId: string,
    decision: ClaudeApprovalDecision
  ): Promise<void> {
    const runtime = this.sessions.get(sessionId);
    const pending = runtime?.pendingApprovals.get(requestId);
    if (!runtime || !pending) {
      throw new Error("No pending approval matches this request.");
    }
    if (pending.submitting) throw new Error("This approval is already being submitted.");
    pending.submitting = true;
    try {
      if (decision === "always_allow" && pending.fingerprint) {
        await this.approvalGrants.remember(runtime.threadId, pending.fingerprint);
        runtime.approvalGrants.add(pending.fingerprint);
      }
      this.sendResponse(pending.jsonRpcId, {
        decision: mapApprovalDecision(decision),
      });
      runtime.pendingApprovals.delete(requestId);
    } finally {
      pending.submitting = false;
    }
  }

  /**
   * Turn a Codex approval request into a `tool.approval_requested` event and
   * remember the JSON-RPC id so the decision can be routed back. The exposed
   * `requestId` is the stringified JSON-RPC id, which is unique per request.
   */
  private handleApprovalRequest(
    runtime: SessionRuntime,
    jsonRpcId: JsonRpcId,
    kind: "command" | "fileChange",
    params: Record<string, unknown>
  ) {
    const requestId = String(jsonRpcId);
    const fingerprint = approvalFingerprint(kind, params, runtime.cwd, runtime.env);
    if (fingerprint && runtime.approvalGrants.has(fingerprint)) {
      this.sendResponse(jsonRpcId, { decision: "acceptForSession" });
      return;
    }
    runtime.pendingApprovals.set(requestId, { jsonRpcId, kind, fingerprint });
    const itemId = typeof params.itemId === "string" ? params.itemId : "";
    this.emit(runtime, {
      type: "tool.approval_requested",
      id: requestId,
      toolUseId: itemId,
      toolName: kind === "fileChange" ? "Edit" : "Shell",
      input: params,
      suggestions: [],
    });
  }

  async listModels(env: Record<string, string>): Promise<CodexModelListItem[]> {
    await this.ensureStarted(env);

    const models: CodexModelListItem[] = [];
    let cursor: string | null = null;

    do {
      const response = await this.call("model/list", {
        cursor,
        includeHidden: false,
        limit: 100,
      }) as {
        data?: CodexModelListItem[];
        nextCursor?: string | null;
      } | null;

      models.push(...(response?.data ?? []));
      cursor = response?.nextCursor ?? null;
    } while (cursor);

    return models;
  }

  private getCollaborationModePayload(
    options: StartPlanTurnOptions
  ): CollaborationModePayload {
    return {
      mode: options.mode === "plan" ? "plan" : "default",
      settings: {
        model: options.model ?? "",
        reasoning_effort: options.reasoningEffort ?? null,
        developer_instructions: null,
      },
    };
  }

  private async createSession(options: StartPlanTurnOptions): Promise<SessionRuntime> {
    const serviceTier = options.serviceTier === "fast" ? "fast" : null;
    const approval = codexAppServerApprovalConfig(
      options.autoApprove ?? DEFAULT_AUTO_APPROVE
    );
    const response = await this.call("thread/start", {
      model: options.model ?? null,
      serviceTier,
      cwd: options.cwd,
      approvalPolicy: approval.approvalPolicy,
      sandbox: approval.sandboxMode,
      // The app-server is shared across worktrees; its process environment
      // belongs to the first caller. Override command env for each thread.
      config: { "shell_environment_policy.set": options.env },
      experimentalRawEvents: false,
      persistExtendedHistory: true,
      ephemeral: false,
    });

    const thread = getThreadFromResponse(response);
    if (!thread?.id) {
      throw new Error("Codex app-server did not return a thread id");
    }

    const runtime: SessionRuntime = {
      sessionId: thread.id,
      threadId: thread.id,
      cwd: options.cwd,
      mode: options.mode ?? "plan",
      startedEmitted: false,
      turnInProgress: false,
      approvalGrants: new Set(),
      env: options.env,
      listeners: new Set(),
      pendingApprovals: new Map(),
      parseEvent: this.codexProvider?.createParser?.() ?? (() => null),
    };
    this.sessions.set(runtime.sessionId, runtime);
    return runtime;
  }

  private async resumeSession(options: StartPlanTurnOptions): Promise<SessionRuntime> {
    const serviceTier = options.serviceTier === "fast" ? "fast" : null;
    const approval = codexAppServerApprovalConfig(
      options.autoApprove ?? DEFAULT_AUTO_APPROVE
    );
    const response = await this.resumeThread({
      threadId: options.resumeSessionId,
      model: options.model ?? null,
      serviceTier,
      cwd: options.cwd,
      approvalPolicy: approval.approvalPolicy,
      sandbox: approval.sandboxMode,
      // The app-server is shared across worktrees; its process environment
      // belongs to the first caller. Override command env for each thread.
      config: { "shell_environment_policy.set": options.env },
      persistExtendedHistory: true,
    });

    const thread = getThreadFromResponse(response);
    const threadId = thread?.id ?? options.resumeSessionId;
    if (!threadId) {
      throw new Error("Codex app-server did not return a thread id");
    }

    const runtime: SessionRuntime = {
      sessionId: threadId,
      threadId,
      cwd: options.cwd,
      mode: options.mode ?? "plan",
      startedEmitted: false,
      turnInProgress: false,
      approvalGrants: new Set(),
      env: options.env,
      listeners: new Set(),
      pendingApprovals: new Map(),
      parseEvent: this.codexProvider?.createParser?.() ?? (() => null),
    };
    this.sessions.set(runtime.sessionId, runtime);
    return runtime;
  }

  /* A previous app-server can still be exiting after its Controller lease
   * is released. Only retry the explicit pre-start ownership rejection;
   * timeouts and turn/start failures have ambiguous delivery and must surface. */
  private async resumeThread(params: Record<string, unknown>): Promise<unknown> {
    const deadline = Date.now() + this.writerRetryMs;
    for (;;) {
      try {
        return await this.call("thread/resume", params);
      } catch (error) {
        if (!(error instanceof Error) ||
            !/^thread .+ already has an active writer$/.test(error.message)) throw error;
        if (Date.now() >= deadline) throw new CodexWriterConflictError(error.message, { cause: error });
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
      }
    }
  }

  private emitStarted(runtime: SessionRuntime, model: string) {
    if (runtime.startedEmitted) return;
    runtime.startedEmitted = true;
    this.emit(runtime, {
      type: "run.started",
      sessionId: runtime.sessionId,
      model,
      workingDirectory: runtime.cwd,
      timestamp: new Date().toISOString(),
    });
  }

  private emit(runtime: SessionRuntime, event: AgentStreamEvent) {
    if (event.type === "user.input_requested") {
      runtime.pendingUserInput = {
        requestId: runtime.pendingUserInput?.requestId ?? "",
        itemId: event.id,
        questions: event.questions,
      };
    }

    for (const listener of runtime.listeners) {
      listener(event);
    }

    if (event.type === "run.completed" || event.type === "run.failed") {
      runtime.turnInProgress = false;
      runtime.currentTurnId = undefined;
      runtime.pendingUserInput = undefined;
      runtime.pendingApprovals.clear();
      runtime.listeners.clear();
      if (event.type === "run.completed") {
        runtime.currentTurn?.resolve();
      } else {
        runtime.currentTurn?.reject(new Error(event.error));
      }
      runtime.currentTurn = undefined;
    }
  }

  private async ensureStarted(env: Record<string, string>): Promise<void> {
    // Assigned synchronously so concurrent callers share one spawn.
    const initialize = (this.initializePromise ??= this.startAppServer(env));
    try {
      await initialize;
    } catch (error) {
      // Drop a failed or timed-out initialize so the next turn spawns a fresh
      // app-server instead of awaiting the same rejection forever (#467).
      if (this.initializePromise === initialize) {
        this.resetChild(error instanceof Error ? error : new Error(String(error)));
      }
      throw error;
    }
  }

  private async startAppServer(env: Record<string, string>): Promise<void> {
    const child = await this.spawnAppServer(env);
    this.child = child;
    this.parser = new JsonRpcStreamParser();

    child.stdout.on("data", (chunk: Buffer) => {
      if (this.child !== child) return;
      const messages = this.parser.push(chunk.toString("utf-8"));
      for (const message of messages) {
        this.handleMessage(message);
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf-8").trim();
      if (text) {
        console.error(`[codex-app-server] ${text}`);
      }
    });

    // Every handler ignores events from a previous child: a late `close` from
    // a replaced process must not wipe the healthy current one.
    child.on("error", (error) => {
      if (this.child !== child) return;
      this.resetChild(error);
    });

    child.on("close", () => {
      if (this.child !== child) return;
      this.failAll(new Error("Codex app-server process exited"));
    });

    // Without a listener, a broken pipe (EPIPE) is an uncaught exception.
    child.stdin.on("error", (error: Error) => {
      if (this.child !== child) return;
      this.resetChild(new Error(`Codex app-server stdin failed: ${error.message}`));
    });

    await this.call("initialize", {
      clientInfo: { name: "controller", version: APP_VERSION },
      capabilities: { experimentalApi: true },
    });
    this.writeMessage({ method: "initialized" });
  }

  private handleMessage(message: JsonRpcMessage) {
    if (message.method) {
      const params = message.params ?? {};
      const runtime = this.findRuntime(params);

      if (message.id !== undefined) {
        if (message.method === "item/tool/requestUserInput" && runtime) {
          const mappedEvent = firstParsedEvent(runtime.parseEvent(JSON.stringify(message)));
          if (mappedEvent?.type === "user.input_requested") {
            runtime.pendingUserInput = {
              requestId: message.id,
              itemId: mappedEvent.id,
              questions: mappedEvent.questions,
            };
            this.emit(runtime, mappedEvent);
            return;
          }
        }

        // Approval requests arrive when auto-approve is off (untrusted policy +
        // read-only sandbox). Surface them as `tool.approval_requested` events
        // and hold the JSON-RPC id so `submitApproval` can answer the live
        // request once the user decides.
        if (
          runtime &&
          (message.method === "item/commandExecution/requestApproval" ||
            message.method === "item/fileChange/requestApproval")
        ) {
          const kind =
            message.method === "item/fileChange/requestApproval"
              ? "fileChange"
              : "command";
          this.handleApprovalRequest(runtime, message.id, kind, params);
          return;
        }

        this.sendError(message.id, `Unsupported app-server request: ${message.method}`);
        return;
      }

      if (!runtime) return;
      const mappedEvent = firstParsedEvent(runtime.parseEvent(JSON.stringify(message)));
      if (!mappedEvent) return;
      if (mappedEvent.type === "run.started" && runtime.startedEmitted) return;
      if (mappedEvent.type === "run.started") {
        runtime.startedEmitted = true;
      }
      this.emit(runtime, mappedEvent);
      return;
    }

    if (message.id === undefined) return;

    const pending = this.pendingCalls.get(message.id);
    if (!pending) return;
    this.pendingCalls.delete(message.id);
    clearTimeout(pending.timer);

    if (message.error) {
      const errorMessage =
        typeof message.error === "string"
          ? message.error
          : message.error.message ?? "Unknown app-server error";
      pending.reject(new Error(errorMessage));
      return;
    }

    pending.resolve(message.result);
  }

  private findRuntime(params: Record<string, unknown>): SessionRuntime | undefined {
    const threadId = params.threadId as string | undefined;
    if (!threadId) return undefined;
    return this.sessions.get(threadId);
  }

  private call(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextRequestId++;
    const timeoutMs = this.timeoutFor(method);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCalls.delete(id);
        reject(new Error(`Codex app-server did not answer ${method} within ${timeoutMs}ms`));
      }, timeoutMs);
      this.pendingCalls.set(id, { resolve, reject, timer });
      try {
        this.sendRequest({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pendingCalls.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private timeoutFor(method: string): number {
    if (method === "initialize") return this.timeouts.initializeMs;
    if (method === "turn/start") return this.timeouts.turnStartMs;
    return this.timeouts.defaultMs;
  }

  private sendRequest(payload: { id: JsonRpcId; method: string; params: Record<string, unknown> }) {
    this.writeMessage({
      jsonrpc: "2.0",
      ...payload,
    });
  }

  private sendResponse(id: JsonRpcId, result: Record<string, unknown>) {
    this.writeMessage({
      jsonrpc: "2.0",
      id,
      result,
    });
  }

  private sendError(id: JsonRpcId, message: string) {
    this.writeMessage({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message },
    });
  }

  private writeMessage(message: Record<string, unknown>) {
    if (!this.child?.stdin.writable) {
      throw new Error("Codex app-server is not writable");
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  /* Kill the current child and fail everything bound to it. The child is
   * detached first, so its eventual `close` is ignored as stale. */
  private resetChild(error: Error) {
    const child = this.child;
    this.failAll(error);
    child?.kill();
  }

  private failAll(error: Error) {
    this.child = null;
    this.initializePromise = null;

    for (const pending of this.pendingCalls.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pendingCalls.clear();

    for (const runtime of this.sessions.values()) {
      if (runtime.turnInProgress) {
        this.emit(runtime, {
          type: "run.failed",
          sessionId: runtime.sessionId,
          error: error.message,
          timestamp: new Date().toISOString(),
        });
      }
    }

    this.sessions.clear();
  }
}

/**
 * Map a Controller approval decision onto the Codex approval-decision enum.
 * Both the command and file-change enums share these three values, so one
 * mapping covers both kinds: `accept` (this once), `acceptForSession` (don't
 * ask again this session), and `decline` (refuse but let the turn continue).
 */
function mapApprovalDecision(
  decision: ClaudeApprovalDecision
): "accept" | "acceptForSession" | "decline" {
  if (decision === "always_allow") return "acceptForSession";
  if (decision === "deny") return "decline";
  return "accept";
}

function buildCodexInput(message: string, attachments: AgentAttachment[]): Record<string, unknown>[] {
  if (attachments.length === 0) {
    return [{ type: "text", text: message, text_elements: [] }];
  }

  const attachmentLines = attachments.map((attachment, index) => {
    const note = attachment.isImage
      ? "also included as an image attachment when supported"
      : "available as a local file";
    return `${index + 1}. ${attachment.name} (${attachment.mimeType || "application/octet-stream"}, ${attachment.size} bytes): ${attachment.path} - ${note}`;
  });

  const input: Record<string, unknown>[] = [
    {
      type: "text",
      text: `${message}\n\nAttached files:\n${attachmentLines.join("\n")}`,
      text_elements: [],
    },
  ];

  for (const attachment of attachments) {
    if (attachment.isImage) {
      // Codex's app-server protocol distinguishes two image variants in
      // `turn/start` input (see `codex app-server generate-json-schema`
      // → v2/TurnStartParams.json):
      //   - `ImageUserInput` (`type: "image"`) requires `url` and has no
      //     `path` field.
      //   - `LocalImageUserInput` (`type: "localImage"`) requires `path`.
      // We hand the agent a filesystem path (`AttachmentMetadata.path`,
      // which Controller owns under its project store), so the
      // local-path variant is the right tag. Using `type: "image"`
      // here is what made the resumed-with-image flow fail with an
      // "invalid params" rejection after #390 routed those turns
      // through the app-server — the latent bug dates back to the
      // original attachments support in #34, but only this PR's
      // routing change made it reachable.
      input.push({ type: "localImage", path: attachment.path });
    }
  }

  return input;
}

function getThreadFromResponse(value: unknown): { id?: string } | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const thread = raw.thread;
  if (!thread || typeof thread !== "object") return null;
  return thread as { id?: string };
}

async function spawnCodexAppServer(env: Record<string, string>): Promise<AppServerChild> {
  // Resolve before spawning so a missing CLI surfaces a clear error rather
  // than an ENOENT from a packaged build's minimal PATH (issue #65).
  const codexCommand = await resolveAgentCommand("codex");
  return spawn(
    codexCommand,
    ["app-server", "--listen", "stdio://", "--enable", "default_mode_request_user_input"],
    {
      env: childProcessEnv(env),
      stdio: ["pipe", "pipe", "pipe"],
    }
  );
}

/* A loaded Codex thread retains its writer until its app-server exits, even
 * after turn/completed and thread/unsubscribe. Scope processes to turns so
 * another Controller process can acquire the thread after our run lease ends.
 * Keep the active manager addressable for interrupts, steering and approvals. */
export class CodexTurnManager {
  private readonly active = new Map<string, CodexAppServerManager>();

  constructor(private readonly options: CodexAppServerManagerOptions = {}) {}

  async startPlanTurn(
    options: StartPlanTurnOptions,
    listener: (event: AgentStreamEvent) => void
  ): Promise<{ sessionId: string; done: Promise<void> }> {
    const manager = new CodexAppServerManager(this.options);
    let sessionId = options.resumeSessionId;
    if (sessionId && this.active.has(sessionId)) {
      throw new Error("A Codex turn is already in progress for this session");
    }
    if (sessionId) this.active.set(sessionId, manager);
    const cleanup = () => {
      manager.shutdown();
      if (sessionId && this.active.get(sessionId) === manager) this.active.delete(sessionId);
    };
    try {
      const turn = await manager.startPlanTurn(options, (event) => {
        if (event.type === "run.started") {
          sessionId = event.sessionId;
          this.active.set(sessionId, manager);
        }
        listener(event);
      });
      return { sessionId: turn.sessionId, done: turn.done.finally(cleanup) };
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  async listModels(env: Record<string, string>): Promise<CodexModelListItem[]> {
    const manager = new CodexAppServerManager(this.options);
    try {
      return await manager.listModels(env);
    } finally {
      manager.shutdown();
    }
  }

  stopSession(sessionId: string): Promise<void> {
    return this.requireActive(sessionId).stopSession(sessionId);
  }

  steerSession(sessionId: string, message: string): Promise<"steered" | "turn-ended"> {
    return this.active.get(sessionId)?.steerSession(sessionId, message) ?? Promise.resolve("turn-ended");
  }

  submitUserInput(sessionId: string, answers: Record<string, string | string[]>): Promise<void> {
    return this.requireActive(sessionId).submitUserInput(sessionId, answers);
  }

  submitApproval(sessionId: string, requestId: string, decision: ClaudeApprovalDecision): Promise<void> {
    return this.requireActive(sessionId).submitApproval(sessionId, requestId, decision);
  }

  shutdown(): void {
    for (const manager of this.active.values()) manager.shutdown();
    this.active.clear();
  }

  private requireActive(sessionId: string): CodexAppServerManager {
    const manager = this.active.get(sessionId);
    if (!manager) throw new Error("No active Codex turn for this session");
    return manager;
  }
}

export const codexAppServerManager = new CodexTurnManager();
