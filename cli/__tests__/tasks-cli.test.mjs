/*
 * `controller tasks` (task board, design §7): argument parsing, `self`
 * resolution, and the HTTP calls each command makes. `fetch` is stubbed;
 * stdout/stderr and `process.exit` are captured.
 */

import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const controllerUrl = pathToFileURL(path.join(repoRoot, "cli", "controller")).href;

async function loadCli() {
  return import(`${controllerUrl}?t=${Date.now()}-${Math.random()}`);
}

/* Run `fn` with fetch stubbed and output captured; exits surface as `exitCode`. */
async function run(fetchStub, fn, env = {}) {
  // The test runner reports results over this process's stdout; let any
  // pending report from the previous test flush before stdout is captured.
  await new Promise((resolve) => setTimeout(resolve, 0));
  const original = {
    fetch: globalThis.fetch,
    exit: process.exit,
    stdout: process.stdout.write.bind(process.stdout),
    stderr: process.stderr.write.bind(process.stderr),
    env: { CONTROLLER_TASK_ID: process.env.CONTROLLER_TASK_ID, CONTROLLER_SESSION_ID: process.env.CONTROLLER_SESSION_ID, CONTROLLER_TASK_COMMENT_LAUNCH_TOKEN: process.env.CONTROLLER_TASK_COMMENT_LAUNCH_TOKEN },
  };
  const calls = [];
  let stdout = "";
  let stderr = "";
  let exitCode = null;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method ?? "GET", body: init?.body ? JSON.parse(init.body) : undefined });
    return fetchStub(String(url), init);
  };
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stdout.write = (chunk) => { stdout += String(chunk); return true; };
  process.stderr.write = (chunk) => { stderr += String(chunk); return true; };
  delete process.env.CONTROLLER_TASK_ID;
  delete process.env.CONTROLLER_SESSION_ID;
  delete process.env.CONTROLLER_TASK_COMMENT_LAUNCH_TOKEN;
  Object.assign(process.env, env);
  try {
    await fn();
  } catch (error) {
    if (error.message !== "__exit__") throw error;
  } finally {
    globalThis.fetch = original.fetch;
    process.exit = original.exit;
    process.stdout.write = original.stdout;
    process.stderr.write = original.stderr;
    for (const [key, value] of Object.entries(original.env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  return { calls, stdout, stderr, exitCode };
}

const json = (status, body) => ({ status, json: async () => body });

const TASK = {
  id: "task-1",
  projectId: "proj-1",
  projectName: "demo",
  worktreeId: "wt-1",
  worktreeName: "fix-login",
  title: "Fix login",
  description: "Steps to reproduce",
  status: "in_review",
  unseen: true,
  primarySessionId: "s1",
  sessions: [{ id: "s1", state: "idle", provider: "claude", title: "Fix login" }],
  childTaskIds: [],
};

test("parseTasks builds create bodies and validates flags", async () => {
  const cli = await loadCli();
  assert.deepEqual(
    cli.parseTasks(["create", "--project", "demo", "--title", "Fix login", "--description", "@spec.md", "--agent", "codex", "--name", "fix-login"]),
    {
      action: "create",
      project: "demo",
      json: false,
      body: { title: "Fix login", description: "@spec.md", provider: "codex", worktreeName: "fix-login" },
    }
  );
  assert.deepEqual(
    cli.parseTasks(["create", "--title", "Phase 2", "--description", "More", "--worktree", "wt-1"]).body,
    { title: "Phase 2", description: "More", worktreeId: "wt-1" }
  );
  assert.deepEqual(cli.parseTasks(["update", "self", "--pr-url", ""]), {
    action: "update",
    taskRef: "self",
    body: { prUrl: "" },
  });
  assert.deepEqual(cli.parseTasks(["list", "--status", "running", "--parent", "self"]), {
    action: "list",
    project: undefined,
    status: "running",
    parentRef: "self",
    json: false,
  });
  for (const argv of [
    ["create", "--title", "x"],
    ["update", "self"],
    ["list", "--status", "blocked"],
    ["done"],
    ["show", "a", "b"],
    ["create", "--title", "x", "--description", "y", "--bogus", "1"],
    ["create", "--title", "x", "--description", "y", "--name", "n", "--worktree", "w"],
  ]) {
    const result = await run(async () => json(500, {}), async () => cli.parseTasks(argv));
    assert.equal(result.exitCode, 1, argv.join(" "));
  }
});

for (const [ref, env] of [
  ["self", {}],
  ["task-1", { CONTROLLER_TASK_ID: "task-1" }],
  ["task-1", { CONTROLLER_SESSION_ID: "additional-session" }],
]) {
  test(`tasks done rejects agent completion: ${JSON.stringify(env)} ${ref}`, async () => {
    const cli = await loadCli();
    const result = await run(async () => json(200, TASK),
      () => cli.runTasks(["done", ref], "http://controller.test"), env);
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /controlled by the user/);
    assert.equal(result.calls.length, 0);
  });
}

test("human explicit-ID completion remains supported", async () => {
  const cli = await loadCli();
  const result = await run(async () => json(200, TASK),
    () => cli.runTasks(["done", "task-1"], "http://controller.test"));
  assert.equal(result.exitCode, null, result.stderr);
  assert.equal(result.calls[0].url, "http://controller.test/api/tasks/task-1/done");
});


test("tasks show self falls back to the session → task lookup", async () => {
  const cli = await loadCli();
  const result = await run(async (url) => {
    if (url.endsWith("/api/tasks/task-1/comments")) return json(200, []);
    if (url.endsWith("/api/tasks/by-session/s1")) return json(200, TASK);
    if (url.endsWith("/api/tasks/task-1")) return json(200, TASK);
    throw new Error(`unexpected fetch ${url}`);
  }, () => cli.runTasks(["show", "self"], "http://controller.test"), { CONTROLLER_SESSION_ID: "s1" });
  assert.equal(result.exitCode, null, result.stderr);
  assert.match(result.stdout, /^Fix login\n/);
  assert.match(result.stdout, /status: in_review \(unseen activity\)/);
  assert.match(result.stdout, /s1 {2}idle {2}claude {2}Fix login \[primary\]/);
  assert.match(result.stdout, /Description:\nSteps to reproduce/);
});

test("tasks show self without any Controller env fails with guidance", async () => {
  const cli = await loadCli();
  const result = await run(async () => json(200, TASK), () => cli.runTasks(["show", "self"], "http://controller.test"));
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /CONTROLLER_TASK_ID or CONTROLLER_SESSION_ID/);
});

test("tasks update reads --description @file and PATCHes the task", async () => {
  const cli = await loadCli();
  const dir = mkdtempSync(path.join(os.tmpdir(), "tasks-cli-"));
  const file = path.join(dir, "desc.md");
  writeFileSync(file, "# Updated\n\nNew plan");
  try {
    const result = await run(async () => json(200, TASK), () =>
      cli.runTasks(["update", "task-1", "--description", `@${file}`, "--title", "Renamed"], "http://controller.test")
    );
    assert.equal(result.exitCode, null, result.stderr);
    assert.equal(result.calls[0].method, "PATCH");
    assert.equal(result.calls[0].url, "http://controller.test/api/tasks/task-1");
    assert.deepEqual(result.calls[0].body, { title: "Renamed", description: "# Updated\n\nNew plan" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tasks list forwards filters and prints one row per task", async () => {
  const cli = await loadCli();
  const result = await run(async (url) => {
    if (url.endsWith("/api/projects")) return json(200, [{ id: "proj-1", name: "demo" }]);
    return json(200, [TASK, { ...TASK, id: "task-2", status: "done", unseen: false, pr: { number: 7, state: "MERGED" } }]);
  }, () => cli.runTasks(["list", "--project", "demo", "--status", "in_review"], "http://controller.test"));
  assert.equal(result.exitCode, null, result.stderr);
  assert.equal(result.calls.at(-1).url, "http://controller.test/api/tasks?projectId=proj-1&status=in_review");
  assert.equal(
    result.stdout,
    "task-1  in_review *  demo/fix-login  Fix login\n" +
      "task-2  done  demo/fix-login  Fix login  PR #7 merged\n"
  );
});

test("tasks create streams progress to stderr and prints the task and link", async () => {
  const cli = await loadCli();
  const events = [
    { type: "log", text: "git worktree add …" },
    { type: "task_created", task: TASK, sessionId: "s1", url: "controller://project/proj-1/worktree/wt-1/session/s1" },
    { type: "done", exitCode: 0 },
  ];
  const stream = new ReadableStream({
    start(controller) {
      for (const event of events) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
      controller.close();
    },
  });
  const result = await run(async (url, init) => {
    if (url.endsWith("/api/projects")) return json(200, [{ id: "proj-1", name: "demo" }]);
    if (url.endsWith("/api/tasks") && init?.method === "POST") return { status: 200, body: stream };
    throw new Error(`unexpected fetch ${url}`);
  }, () => cli.runTasks(["create", "--project", "demo", "--title", "Fix login", "--description", "Steps"], "http://controller.test"), {
    CONTROLLER_SESSION_ID: "coord-1",
  });
  assert.equal(result.exitCode, null, result.stderr);
  const post = result.calls.find((call) => call.method === "POST");
  assert.deepEqual(post.body, { title: "Fix login", description: "Steps", projectId: "proj-1", callerSessionId: "coord-1" });
  assert.match(result.stderr, /git worktree add/);
  assert.equal(
    result.stdout,
    "Created task task-1: Fix login\n  worktree fix-login (wt-1), session s1\n" +
      "Open in Controller: controller://project/proj-1/worktree/wt-1/session/s1\n"
  );
});

test("tasks create surfaces a failed stream as an error exit", async () => {
  const cli = await loadCli();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: "error", text: "Failed to start the task's session: boom" })}\n\n`));
      controller.close();
    },
  });
  const result = await run(async (url) => {
    if (url.endsWith("/api/projects")) return json(200, [{ id: "proj-1", name: "demo" }]);
    return { status: 200, body: stream };
  }, () => cli.runTasks(["create", "--project", "demo", "--title", "T", "--description", "D"], "http://controller.test"));
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /boom/);
});

test("sessions start --task fills the project and worktree from the task", async () => {
  const cli = await loadCli();
  const result = await run(async (url) => {
    if (url.endsWith("/api/tasks/task-1")) return json(200, TASK);
    if (url.endsWith("/api/projects")) return json(200, [{ id: "proj-1", name: "demo" }]);
    if (url.endsWith("/api/projects/proj-1/sessions")) return json(200, { sessionId: "s2", url: "controller://x" });
    throw new Error(`unexpected fetch ${url}`);
  }, () => cli.runSessions(["start", "Review the PR", "--task", "task-1"], "http://controller.test"));
  assert.equal(result.exitCode, null, result.stderr);
  const post = result.calls.find((call) => call.method === "POST");
  assert.equal(post.body.taskId, "task-1");
  assert.equal(post.body.worktreeId, "wt-1");
  assert.match(result.stdout, /Started session s2/);
});

test("tasks comment self resolves its task and posts session attribution", async () => {
  const cli = await loadCli();
  const result = await run(async (url, init) => {
    if (url.endsWith("/by-session/s1")) return json(200, TASK);
    assert.ok(url.endsWith("/task-1/comments"));
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(init.body), { body: "Verified tests", sessionId: "s1", cwd: process.cwd() });
    return json(201, { id: "comment-1" });
  }, () => cli.runTasks(["comment", "self", "Verified tests"], "http://controller.test"), { CONTROLLER_SESSION_ID: "s1" });
  assert.equal(result.exitCode, null, result.stderr);
  assert.match(result.stdout, /comment-1/);
});

test("tasks comment prefers the active launch token to an inherited session ID", async () => {
  const cli = await loadCli();
  const result = await run(async () => json(201, { id: "comment-1" }),
    () => cli.runTasks(["comment", "self", "First turn"], "http://controller.test"),
    { CONTROLLER_TASK_ID: "task-1", CONTROLLER_SESSION_ID: "old-session", CONTROLLER_TASK_COMMENT_LAUNCH_TOKEN: "launch" });
  assert.equal(result.exitCode, null, result.stderr);
  assert.deepEqual(result.calls.map((call) => call.body), [{ body: "First turn", launchToken: "launch", cwd: process.cwd() }]);
});

test("tasks comment records human attribution outside an agent session", async () => {
  const cli = await loadCli();
  const result = await run(async () => json(201, { id: "comment-1" }),
    () => cli.runTasks(["comment", "task-1", "Reviewed"], "http://controller.test"));
  assert.equal(result.exitCode, null, result.stderr);
  assert.deepEqual(result.calls.map((call) => call.body), [{ body: "Reviewed", authorKind: "user", cwd: process.cwd() }]);
});

test("tasks comment rejects an agent with only a task ID", async () => {
  const cli = await loadCli();
  const result = await run(async () => json(201, { id: "unexpected" }),
    () => cli.runTasks(["comment", "self", "First turn"], "http://controller.test"),
    { CONTROLLER_TASK_ID: "task-1" });
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /Could not verify this agent session/);
  assert.deepEqual(result.calls, []);
});

test("tasks verify sends a separate follow-up only with approval", async () => {
  const cli = await loadCli();
  const args = ["verify", "task-1", "approve", "attempt-1", "Verified ten letters"];
  const followUp = "Please confirm the spelling.";
  const { calls, exitCode } = await run(async () => json(200, {}), () =>
    cli.runTasks([...args, "--follow-up", followUp], "http://controller.test"), { CONTROLLER_SESSION_ID: "verifier" });
  assert.equal(exitCode, null);
  assert.deepEqual(calls[0].body, { cwd: process.cwd(), action: "approve", text: args[4], attempt: args[3], sessionId: "verifier", followUp });
  assert.equal(cli.parseTasks(args).followUp, undefined);
  for (const invalid of [[...args, "--follow-up", " "], [...args, "--follow-up"],
    ["verify", "task-1", "pass", "attempt-1", "Passed", "--follow-up", followUp]]) {
    const result = await run(async () => json(200, {}), () => cli.runTasks(invalid, "http://controller.test"));
    assert.equal(result.exitCode, 1);
    assert.deepEqual(result.calls, []);
  }
});
