import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import {
  CodexAppServerManager,
  type AppServerChild,
  type CallTimeouts,
} from "../codex-app-server.js";
import type { AgentStreamEvent } from "../agents.js";

interface JsonRpcRequest {
  id?: number;
  method: string;
  result?: { decision?: string };
  params?: Record<string, unknown>;
}

type Responder = (request: JsonRpcRequest, child: FakeChild) => void;

/* In-memory stand-in for a `codex app-server` process. Each request written
 * to stdin is handed to `respond`, which can reply via `reply`/`fail` or stay
 * silent to simulate a hung server. */
class FakeChild extends EventEmitter implements AppServerChild {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin: Writable;
  readonly requests: JsonRpcRequest[] = [];
  killed = false;

  constructor(respond: Responder) {
    super();
    let buffered = "";
    this.stdin = new Writable({
      write: (chunk: Buffer, _encoding, callback) => {
        buffered += chunk.toString("utf-8");
        let newline = buffered.indexOf("\n");
        while (newline !== -1) {
          const request = JSON.parse(buffered.slice(0, newline)) as JsonRpcRequest;
          buffered = buffered.slice(newline + 1);
          this.requests.push(request);
          respond(request, this);
          newline = buffered.indexOf("\n");
        }
        callback();
      },
    });
  }

  reply(id: number, result: unknown) {
    this.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  }

  fail(id: number, message: string) {
    this.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { message } })}\n`);
  }

  kill(): boolean {
    this.killed = true;
    return true;
  }
}

const FAST_TIMEOUTS: CallTimeouts = { initializeMs: 50, turnStartMs: 50, defaultMs: 50 };

function managerWith(responders: Responder[]) {
  const children: FakeChild[] = [];
  const manager = new CodexAppServerManager({
    timeouts: FAST_TIMEOUTS,
    spawnAppServer: async () => {
      const respond = responders[children.length] ?? responders[responders.length - 1];
      const child = new FakeChild(respond);
      children.push(child);
      return child;
    },
  });
  return { manager, children };
}

const healthy: Responder = (request, child) => {
  if (request.id === undefined) return;
  if (request.method === "thread/start") {
    child.reply(request.id, { thread: { id: "thread-1" } });
  } else if (request.method === "turn/start") {
    child.reply(request.id, { turn: { id: "turn-1" } });
  } else {
    child.reply(request.id, {});
  }
};

const rejectsInitialize: Responder = (request, child) => {
  if (request.method === "initialize" && request.id !== undefined) {
    child.fail(request.id, "initialize exploded");
  }
};

const silent: Responder = () => {};

const turnStartHangs: Responder = (request, child) => {
  if (request.method === "turn/start") return;
  healthy(request, child);
};

const turnOptions = { message: "hi", cwd: "/tmp", env: {}, mode: "default" as const };

test("a rejected initialize is not cached: the next call spawns a fresh app-server", async () => {
  const { manager, children } = managerWith([rejectsInitialize, healthy]);

  await assert.rejects(() => manager.listModels({}), /initialize exploded/);
  assert.equal(children.length, 1);
  assert.equal(children[0].killed, true);

  assert.deepEqual(await manager.listModels({}), []);
  assert.equal(children.length, 2);
});

test("an initialize that never answers times out and the next call respawns", async () => {
  const { manager, children } = managerWith([silent, healthy]);

  await assert.rejects(() => manager.listModels({}), /did not answer initialize within 50ms/);
  assert.equal(children[0].killed, true);

  await manager.listModels({});
  assert.equal(children.length, 2);
});

test("a turn/start that never answers rejects after the timeout and emits run.failed", async () => {
  const { manager } = managerWith([turnStartHangs]);
  const events: AgentStreamEvent[] = [];

  await assert.rejects(
    () => manager.startPlanTurn(turnOptions, (event) => events.push(event)),
    /did not answer turn\/start within 50ms/
  );

  assert.deepEqual(
    events.map((event) => event.type),
    ["run.started", "run.failed"]
  );
});

test("a late close from a previous child does not clear the current child or sessions", async () => {
  const { manager, children } = managerWith([rejectsInitialize, healthy]);
  await assert.rejects(() => manager.listModels({}));

  const turn = await manager.startPlanTurn(turnOptions, () => {});
  turn.done.catch(() => {});
  children[0].emit("close");

  // The session survived: steering reaches the current child.
  assert.equal(await manager.steerSession(turn.sessionId, "more"), "steered");
  assert.equal(children.length, 2);
  assert.ok(children[1].requests.some((request) => request.method === "turn/steer"));
});

test("an EPIPE on stdin fails pending calls instead of throwing uncaught", async () => {
  const { manager, children } = managerWith([silent, healthy]);
  const pending = manager.listModels({});
  await new Promise((resolve) => setImmediate(resolve));

  const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
  children[0].stdin.emit("error", epipe);

  await assert.rejects(pending, /stdin failed: write EPIPE/);
  assert.equal(children[0].killed, true);
  await manager.listModels({});
  assert.equal(children.length, 2);
});

test("shared app-server scopes command environments to new and resumed threads", async () => {
  const { manager, children } = managerWith([healthy]);
  try {
    await manager.startPlanTurn({
      ...turnOptions, env: { PORT_OFFSET: "3", CONTROLLER_SESSION_ID: "first" },
    }, () => {});
    await manager.startPlanTurn({
      ...turnOptions, env: { PORT_OFFSET: "6", CONTROLLER_SESSION_ID: "second" },
    }, () => {});
    await manager.startPlanTurn({
      ...turnOptions, resumeSessionId: "resumed-thread", env: { PORT_OFFSET: "0" },
    }, () => {});
    assert.equal(children.length, 1);
    const requests = children[0].requests.filter(
      (request) => request.method === "thread/start" || request.method === "thread/resume"
    );
    assert.deepEqual(requests.map((request) => request.params?.config), [
      { "shell_environment_policy.set": { PORT_OFFSET: "3", CONTROLLER_SESSION_ID: "first" } },
      { "shell_environment_policy.set": { PORT_OFFSET: "6", CONTROLLER_SESSION_ID: "second" } },
      { "shell_environment_policy.set": { PORT_OFFSET: "0" } },
    ]);
  } finally {
    await manager.shutdown();
  }
});

test("turn-scoped processes release writers before another Controller resumes", async () => {
  const { CodexTurnManager } = await import("../codex-app-server.js");
  let owner: FakeChild | undefined;
  const children: FakeChild[] = [];
  const poolOptions = {
    spawnAppServer: async () => {
      const child = new FakeChild((request, child) => {
        if (request.id === undefined) return;
        if (request.method === "thread/start" || request.method === "thread/resume") {
          if (owner && !owner.killed && owner !== child) {
            child.fail(request.id, "thread thread-1 already has an active writer");
          } else {
            owner = child;
            child.reply(request.id, { thread: { id: "thread-1" } });
          }
        } else healthy(request, child);
      });
      children.push(child);
      return child;
    },
  };
  const first = new CodexTurnManager(poolOptions);
  const second = new CodexTurnManager(poolOptions);
  const options = { message: "hello", cwd: "/tmp", env: {} };
  try {
    const initial = await first.startPlanTurn(options, () => {});
    children[0].stdout.write(JSON.stringify({ method: "turn/completed", params: {
      threadId: initial.sessionId, turn: { id: "turn-1", status: "completed" },
    } }) + "\n");
    await initial.done;
    assert.equal(children[0].killed, true);
    const events: AgentStreamEvent[] = [];
    const resumed = await second.startPlanTurn({ ...options, resumeSessionId: initial.sessionId }, e => events.push(e));
    children[1].stdout.write(JSON.stringify({ method: "turn/completed", params: {
      threadId: resumed.sessionId, turn: { id: "turn-1", status: "completed" },
    } }) + "\n");
    await resumed.done;
    assert.equal(resumed.sessionId, initial.sessionId);
    assert.equal(events.filter(e => e.type === "run.completed").length, 1);
    assert.equal(children[1].requests.filter(r => r.method === "turn/start").length, 1);
    assert.equal(children[1].killed, true);
  } finally {
    first.shutdown(); second.shutdown();
  }
});

test("writer conflicts retry resume without starting or echoing the turn twice", async () => {
  let resumes = 0;
  const { manager, children } = managerWith([(request, child) => {
    if (request.method === "thread/resume" && request.id !== undefined) {
      if (++resumes === 1) child.fail(request.id, "thread thread-1 already has an active writer");
      else child.reply(request.id, { thread: { id: "thread-1" } });
    } else healthy(request, child);
  }]);
  const events: AgentStreamEvent[] = [];
  try {
    const turn = await manager.startPlanTurn({ message: "wake", cwd: "/tmp", env: {}, resumeSessionId: "thread-1" }, e => events.push(e));
    assert.equal(resumes, 2);
    assert.equal(events.filter(e => e.type === "run.started").length, 1);
    assert.equal(children[0].requests.filter(r => r.method === "turn/start").length, 1);
    children[0].stdout.write(JSON.stringify({ method: "turn/completed", params: {
      threadId: turn.sessionId, turn: { id: "turn-1", status: "completed" },
    } }) + "\n");
    await turn.done;
  } finally { manager.shutdown(); }
});

test("session grants survive turn cleanup and a different Controller manager without broadening scope", async () => {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const { CodexTurnManager } = await import("../codex-app-server.js");
  const { approvalFingerprint } = await import("../codex-approval-grants.js");
  const home = await fs.mkdtemp(path.resolve(".approval-test-"));
  const previousHome = process.env.CONTROLLER_HOME;
  process.env.CONTROLLER_HOME = home;
  const children: FakeChild[] = [];
  const options = {
    spawnAppServer: async () => {
      const child = new FakeChild(healthy);
      children.push(child);
      return child;
    },
  };
  const first = new CodexTurnManager(options);
  const second = new CodexTurnManager(options);
  const events: AgentStreamEvent[] = [];
  const turnOptions = { message: "hello", cwd: "/workspace", env: { PORT: "3000" }, autoApprove: false };
  const command = { command: "npm test", cwd: "/workspace", reason: "Run tests", environmentId: "local" };
  const file = { grantRoot: "/workspace/src", reason: "Write files" };
  function request(child: FakeChild, id: number, kind: "command" | "fileChange", context: Record<string, string>) {
    child.stdout.write(JSON.stringify({ id, method: kind === "command"
      ? "item/commandExecution/requestApproval" : "item/fileChange/requestApproval",
    params: { threadId: "thread-1", turnId: `turn-${id}`, itemId: `item-${id}`, startedAtMs: id, ...context } }) + "\n");
  }
  function complete(child: FakeChild) {
    child.stdout.write(JSON.stringify({ method: "turn/completed", params: {
      threadId: "thread-1", turn: { id: "turn-1", status: "completed" },
    } }) + "\n");
  }
  try {
    const initial = await first.startPlanTurn(turnOptions, e => events.push(e));
    request(children[0], 100, "command", command);
    await first.submitApproval(initial.sessionId, "100", "always_allow");
    request(children[0], 101, "fileChange", file);
    await first.submitApproval(initial.sessionId, "101", "always_allow");
    request(children[0], 102, "command", { ...command, command: "npm run once" });
    await first.submitApproval(initial.sessionId, "102", "allow");
    request(children[0], 103, "command", { ...command, command: "npm run denied" });
    await first.submitApproval(initial.sessionId, "103", "deny");
    complete(children[0]);
    await initial.done;
    assert.equal(children[0].killed, true);
    events.length = 0;

    const resumed = await second.startPlanTurn({ ...turnOptions, env: { ...turnOptions.env, CONTROLLER_SESSION_ID: initial.sessionId, CONTROLLER_TASK_ID: "task-created-after-first-turn", CONTROLLER_SERVER_URL: "http://localhost:3355" }, resumeSessionId: initial.sessionId }, e => events.push(e));
    request(children[1], 200, "command", command);
    request(children[1], 201, "fileChange", file);
    assert.equal(events.filter(e => e.type === "tool.approval_requested").length, 0);
    for (const id of [200, 201]) {
      assert.equal(children[1].requests.find(r => r.id === id)?.result?.decision, "acceptForSession");
    }
    const changes = [
      { ...command, command: "npm run once" },
      { ...command, command: "npm run denied" },
      { ...command, command: "npm publish" },
      { ...command, cwd: "/elsewhere" },
      { ...command, reason: "Needs extra access" },
    ];
    changes.forEach((context, i) => request(children[1], 300 + i, "command", context));
    request(children[1], 400, "fileChange", { ...file, grantRoot: "/elsewhere" });
    request(children[1], 401, "fileChange", { reason: "Write files" });
    assert.equal(events.filter(e => e.type === "tool.approval_requested").length, 7);
    assert.notEqual(approvalFingerprint("command", command, turnOptions.cwd, turnOptions.env),
      approvalFingerprint("command", command, turnOptions.cwd, { PORT: "4000" }));
    complete(children[1]);
    await resumed.done;

    events.length = 0;
    const unrelated = await first.startPlanTurn({ ...turnOptions, resumeSessionId: "thread-2" }, e => events.push(e));
    children[2].stdout.write(JSON.stringify({ id: 500, method: "item/commandExecution/requestApproval",
      params: { threadId: "thread-2", itemId: "item-500", ...command } }) + "\n");
    assert.equal(events.filter(e => e.type === "tool.approval_requested").length, 1);
    children[2].stdout.write(JSON.stringify({ method: "turn/completed", params: {
      threadId: "thread-2", turn: { id: "turn-2", status: "completed" },
    } }) + "\n");
    await unrelated.done;
  } finally {
    first.shutdown(); second.shutdown();
    if (previousHome === undefined) delete process.env.CONTROLLER_HOME;
    else process.env.CONTROLLER_HOME = previousHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("a failed durable grant write leaves the approval pending for retry", async () => {
  const child = new FakeChild(healthy);
  const manager = new CodexAppServerManager({
    spawnAppServer: async () => child,
    approvalGrants: {
      load: async () => new Set(),
      remember: async () => { throw new Error("grant store unavailable"); },
    },
  });
  try {
    const turn = await manager.startPlanTurn(turnOptions, () => {});
    child.stdout.write(JSON.stringify({ id: 100, method: "item/commandExecution/requestApproval",
      params: { threadId: turn.sessionId, itemId: "item-100", command: "npm test", cwd: "/tmp" } }) + "\n");
    await assert.rejects(manager.submitApproval(turn.sessionId, "100", "always_allow"), /grant store unavailable/);
    assert.equal(child.requests.some(r => r.id === 100), false);
    await manager.submitApproval(turn.sessionId, "100", "allow");
    assert.equal(child.requests.find(r => r.id === 100)?.result?.decision, "accept");
    child.stdout.write(JSON.stringify({ method: "turn/completed", params: {
      threadId: turn.sessionId, turn: { id: "turn-1", status: "completed" },
    } }) + "\n");
    await turn.done;
  } finally { manager.shutdown(); }
});

test("an exhausted writer retry is distinguishable and never starts or echoes a turn", async () => {
  const { CodexWriterConflictError } = await import("../codex-app-server.js");
  const child = new FakeChild((request, child) => {
    if (request.method === "thread/resume" && request.id !== undefined) {
      child.fail(request.id, "thread thread-1 already has an active writer");
    } else healthy(request, child);
  });
  const manager = new CodexAppServerManager({ spawnAppServer: async () => child, writerRetryMs: 0 });
  const events: AgentStreamEvent[] = [];
  try {
    await assert.rejects(manager.startPlanTurn({ ...turnOptions, resumeSessionId: "thread-1" }, e => events.push(e)), CodexWriterConflictError);
    assert.equal(child.requests.filter(r => r.method === "thread/resume").length, 1);
    assert.equal(child.requests.filter(r => r.method === "turn/start").length, 0);
    assert.deepEqual(events, []);
  } finally { manager.shutdown(); }
});

test("legacy Codex Plan values start default collaboration turns", async () => {
  const { manager, children } = managerWith([healthy]);
  const turn = await manager.startPlanTurn({ ...turnOptions, mode: "plan" }, () => {});
  turn.done.catch(() => {});
  const request = children[0].requests.find((request) => request.method === "turn/start");
  assert.deepEqual(request?.params?.collaborationMode, {
    mode: "default", settings: { model: "", reasoning_effort: null, developer_instructions: null },
  });
  await manager.shutdown();
});

test("Codex async questions use structured metadata and never invent a JSON-RPC request", async () => {
  const { manager, children } = managerWith([healthy]);
  const events: AgentStreamEvent[] = [];
  await manager.startPlanTurn(turnOptions, (event) => events.push(event));
  const child = children[0];
  const text = "Choose?\n- Option A\n- Option B";
  const item = { type: "agentMessage", id: "call_1", text, phase: "final_answer" };
  const questions = [{ title: "Choose?", options: ["Option A", "Option B"] }];
  const notify = (fields: object) => child.stdout.write(JSON.stringify({
    method: "item/completed",
    params: { threadId: "thread-1", item: { ...item, ...fields } },
  }) + "\n");

  for (const fields of [{}, { delivery: "async" }, { delivery: "async", questions: [{}] }]) {
    notify(fields);
    assert.deepEqual(events.at(-1), { type: "assistant.text", text, phase: "final_answer" });
  }
  notify({ delivery: "async", questions: [...questions, { title: "Why?", options: null }] });
  assert.deepEqual(events.at(-1), {
    type: "user.input_requested", delivery: "async", id: "call_1",
    questions: [
      { id: "call_1:0", header: "Question", question: "Choose?", options: [
        { label: "Option A", description: "" }, { label: "Option B", description: "" },
      ] },
      { id: "call_1:1", header: "Question", question: "Why?", options: [] },
    ],
  });
  await assert.rejects(manager.submitUserInput("thread-1", {}), /not waiting/);

  child.stdout.write(JSON.stringify({
    method: "item/tool/requestUserInput", id: 91,
    params: { threadId: "thread-1", itemId: "sync", questions: [
      { id: "choice", header: "Choice", question: "Choose?", options: [] },
    ] },
  }) + "\n");
  await manager.submitUserInput("thread-1", { choice: "Option B" });
  assert.deepEqual(child.requests.at(-1)?.result, { answers: { choice: { answers: ["Option B"] } } });
  assert.equal(child.requests.at(-1)?.id, 91);
  await assert.rejects(manager.submitUserInput("thread-1", { choice: "Option B" }), /not waiting/);
  manager.shutdown();
});

test("turn completion before a lost steer reply does not authorize fallback", async () => {
  const { manager } = managerWith([(request, child) => {
    if (request.method !== "turn/steer") return healthy(request, child);
    child.stdout.write(JSON.stringify({
      method: "turn/completed",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } },
    }) + "\n");
  }]);
  const turn = await manager.startPlanTurn(turnOptions, () => {});
  await assert.rejects(manager.steerSession(turn.sessionId, "Option B"), /did not answer turn\/steer/);
  await turn.done;
  manager.shutdown();
});
