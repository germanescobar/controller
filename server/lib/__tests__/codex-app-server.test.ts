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
    manager.shutdown();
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
