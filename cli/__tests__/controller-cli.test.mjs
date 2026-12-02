/*
 * Smoke tests for the unified `controller` CLI (issue #178).
 *
 * The CLI is dependency-free on purpose so it can be copied into packaged
 * builds without a build step, which means tests have to reach into it via
 * `import()` + a file URL (no extension to resolve). We stub `globalThis.fetch`
 * to assert the dispatcher wires the parsed subcommand to the right
 * `/api/integrations/<endpoint>` route and passes `cwd` along so the gateway
 * can scope the lookup to the worktree.
 */

import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const controllerUrl = pathToFileURL(path.join(repoRoot, "cli", "controller")).href;

/* Reload the CLI module to defeat `isMain` side-effects from a previous test. */
async function loadCli() {
  return import(`${controllerUrl}?t=${Date.now()}-${Math.random()}`);
}

test("runIntegrations is defined (regression for issue #178)", async () => {
  const cli = await loadCli();
  assert.equal(typeof cli.runIntegrations, "function");
});

test("connection diagnostic names the attempted URL and cause without credentials", async () => {
  const cli = await loadCli();
  const message = cli.connectionError("http://user:secret@localhost:3171", {
    cause: { code: "ECONNREFUSED" },
  });
  assert.match(message, /http:\/\/localhost:3171/);
  assert.match(message, /ECONNREFUSED/);
  assert.match(message, /CONTROLLER_SERVER_URL/);
  assert.doesNotMatch(message, /user|secret/);
});

test("CLI recovers a stale local runtime port for the same Controller home", async () => {
  const { createHash } = await import("node:crypto");
  const { statSync } = await import("node:fs");
  const home = mkdtempSync(path.join(os.tmpdir(), "controller-cli-discovery-"));
  const stats = statSync(home, { bigint: true });
  const homeId = createHash("sha256").update(`inode:${stats.dev}:${stats.ino}`).digest("hex");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url) === "http://localhost:4500/api/instance") {
      return { ok: true, json: async () => ({ homeId }) };
    }
    throw new Error("connection refused");
  };
  try {
    const cli = await loadCli();
    assert.equal(await cli.resolveLiveServerUrl("http://localhost:3171", home), "http://localhost:4500");
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI recovers a dev server that restarted below the stale port", async () => {
  const { createHash } = await import("node:crypto");
  const { statSync } = await import("node:fs");
  const home = mkdtempSync(path.join(os.tmpdir(), "controller-cli-dev-discovery-"));
  const devRoot = path.join(home, "dev", "launch");
  mkdirSync(devRoot, { recursive: true });
  const stats = statSync(home, { bigint: true });
  const homeId = createHash("sha256").update(`inode:${stats.dev}:${stats.ino}`).digest("hex");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url) === "http://localhost:3102/api/instance") {
      return { ok: true, json: async () => ({ homeId }) };
    }
    throw new Error("connection refused");
  };
  try {
    const cli = await loadCli();
    assert.equal(await cli.resolveLiveServerUrl("http://localhost:3171", devRoot), "http://localhost:3102");
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI prefers the legacy packaged app over a same-home dev server", async () => {
  const { createHash } = await import("node:crypto");
  const { statSync } = await import("node:fs");
  const home = mkdtempSync(path.join(os.tmpdir(), "controller-cli-legacy-"));
  mkdirSync(path.join(home, "bin"));
  writeFileSync(path.join(home, "bin", "controller"), "fixture");
  const stats = statSync(home, { bigint: true });
  const homeId = createHash("sha256").update(`inode:${stats.dev}:${stats.ino}`).digest("hex");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url) === "http://localhost:4500/api/agent-providers") return { ok: true };
    if (String(url) === "http://localhost:4583/api/instance") return { ok: true, json: async () => ({ homeId }) };
    throw new Error("connection refused");
  };
  try {
    const cli = await loadCli();
    assert.equal(await cli.resolveLiveServerUrl("http://localhost:3171", home), "http://localhost:4500");
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI reports a stopped dev server using only an isolated runtime", () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "controller-cli-diagnostic-"));
  try {
    writeFileSync(path.join(home, "controller-runtime.json"), '{"serverUrl":"http://127.0.0.1:65534"}');
    const result = spawnSync(process.execPath, [path.join(repoRoot, "cli", "controller"), "projects", "list"], {
      env: { ...process.env, CONTROLLER_HOME: home, CONTROLLER_SERVER_URL: "" },
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /http:\/\/127\.0\.0\.1:65534.*ECONNREFUSED/);
    assert.match(result.stderr, /controller-runtime\.json/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("parseIntegrations maps subcommands to gateway endpoints", async () => {
  const cli = await loadCli();
  assert.deepEqual(cli.parseIntegrations(["list"]), { action: "gateway", endpoint: "list", body: {} });
  assert.deepEqual(
    cli.parseIntegrations(["search", "openapi", "auth"]),
    { action: "gateway", endpoint: "search", body: { query: "openapi auth" } }
  );
  assert.deepEqual(
    cli.parseIntegrations(["call", "Trello", "createCard", "--json", '{"idList":"abc"}']),
    { action: "gateway", endpoint: "call", body: { integration: "Trello", tool: "createCard", args: { idList: "abc" } } }
  );
});

test("runIntegrations POSTs to /api/integrations/gateway/<endpoint> and prints the result", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return {
      status: 200,
      json: async () => ({ connections: [{ name: "Trello", mode: "rest", kind: "request", summary: "ok" }] }),
    };
  };
  const originalCwd = process.cwd();
  const originalStdout = process.stdout.write.bind(process.stdout);
  const stdoutChunks = [];
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runIntegrations(["list"], "http://controller.test");
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
    process.chdir(originalCwd);
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://controller.test/api/integrations/gateway/list");
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.cwd, originalCwd);
  assert.deepEqual(stdoutChunks.join(""), "Trello  [rest/request]  ok\n");
});

test("runIntegrations surfaces server errors as a non-zero exit", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    status: 400,
    json: async () => ({ error: "No enabled integration named \"Nope\"." }),
  });
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(() => cli.runIntegrations(["status", "Nope"], "http://controller.test"), /__exit__/);
  } finally {
    globalThis.fetch = originalFetch;
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /No enabled integration named "Nope"\./);
});

// ---------------------------------------------------------------------------
// terminal CLI parser + dispatcher (issue #261)
// ---------------------------------------------------------------------------

test("parseTerminal maps list/run/snapshot/tail to action payloads", async () => {
  const cli = await loadCli();
  assert.deepEqual(cli.parseTerminal(["list"]), { action: "list", params: {} });
  assert.deepEqual(cli.parseTerminal(["create"]), { action: "create", params: { terminalId: "agent" } });
  assert.deepEqual(cli.parseTerminal(["create", "dev"]), { action: "create", params: { terminalId: "dev" } });
  // `run` keeps the command verbatim, joining everything after the id.
  assert.deepEqual(
    cli.parseTerminal(["run", "build", "npm", "run", "dev"]),
    { action: "run", params: { terminalId: "build", command: "npm run dev" } }
  );
  // `--lines` is parsed regardless of position and coerced to a number.
  assert.deepEqual(
    cli.parseTerminal(["snapshot", "build", "--lines", "50"]),
    { action: "snapshot", params: { terminalId: "build", lines: 50 } }
  );
  assert.deepEqual(
    cli.parseTerminal(["snapshot", "build"]),
    { action: "snapshot", params: { terminalId: "build" } }
  );
  assert.deepEqual(
    cli.parseTerminal(["tail", "build", "--follow"]),
    { action: "tail", params: { terminalId: "build", follow: true } }
  );
  assert.deepEqual(
    cli.parseTerminal(["tail", "build"]),
    { action: "tail", params: { terminalId: "build", follow: false } }
  );
});

test("parseTerminal requires a terminal id for run/snapshot/tail", async () => {
  const cli = await loadCli();
  for (const argv of [["run"], ["snapshot"], ["tail"], ["run", "build"]]) {
    const originalExit = process.exit;
    const originalStderr = process.stderr.write.bind(process.stderr);
    let exitCode = null;
    process.exit = (code) => {
      exitCode = code;
      throw new Error("__exit__");
    };
    process.stderr.write = () => true;
    try {
      await assert.rejects(async () => cli.parseTerminal(argv), /__exit__/);
    } finally {
      process.exit = originalExit;
      process.stderr.write = originalStderr;
    }
    assert.equal(exitCode, 1, `expected ${JSON.stringify(argv)} to fail`);
  }
});

test("runTerminal list POSTs to /api/terminal/command and prints one row per terminal", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const calls = [];
  const stdoutChunks = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return {
      status: 200,
      json: async () => ({
        ok: true,
        projectId: "p1",
        worktreeId: "w1",
        terminals: [
          { id: "default", label: "default", attached: true },
          { id: "build", label: "build", attached: false },
        ],
      }),
    };
  };
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runTerminal(["list"], "http://controller.test");
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://controller.test/api/terminal/command");
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.action, "list");
  assert.equal(body.cwd, process.cwd());
  const out = stdoutChunks.join("");
  assert.match(out, /default {2}\[attached\]/);
  assert.match(out, /\bbuild\b/);
});

test("runTerminal surfaces a server error as a non-zero exit", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    status: 404,
    json: async () => ({ ok: false, error: 'No terminal "build" is open in this worktree.' }),
  });
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      () => cli.runTerminal(["snapshot", "build"], "http://controller.test"),
      /__exit__/
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /No terminal "build" is open/);
});

// ---------------------------------------------------------------------------
// HTTP error reporting + numeric flag validation (issue #457)
// ---------------------------------------------------------------------------

/* Run `fn` with `fetch` stubbed and `process.exit`/stderr captured. */
async function runExpectingExit(fetchStub, fn) {
  const originalFetch = globalThis.fetch;
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  globalThis.fetch = fetchStub;
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(async () => await fn(), /__exit__/);
  } finally {
    globalThis.fetch = originalFetch;
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  return { exitCode, stderrText };
}

test("runWorktrees create reports a pre-stream 409 instead of a missing-payload error", async () => {
  const cli = await loadCli();
  const { exitCode, stderrText } = await runExpectingExit(async (url, init) => {
    if (String(url).endsWith("/api/projects")) {
      return { status: 200, json: async () => [{ id: "proj-1", name: "demo" }] };
    }
    if (String(url).endsWith("/api/projects/proj-1/worktrees") && init?.method === "POST") {
      return { status: 409, json: async () => ({ error: "worktree with this name already exists" }) };
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  }, () => cli.runWorktrees(["create", "demo", "--name", "dup"], "http://controller.test"));
  assert.equal(exitCode, 1);
  assert.match(stderrText, /already exists/);
  assert.doesNotMatch(stderrText, /without a worktree payload/);
});

test("runSkills list fails on a 5xx without an error field instead of printing an empty list", async () => {
  const cli = await loadCli();
  const { exitCode, stderrText } = await runExpectingExit(
    async () => ({ status: 500, json: async () => ({}) }),
    () => cli.runSkills(["list"], "http://controller.test")
  );
  assert.equal(exitCode, 1);
  assert.match(stderrText, /HTTP 500/);
  assert.doesNotMatch(stderrText, /No unified skills/);
});

test("runSkills keeps the server hint on an error", async () => {
  const cli = await loadCli();
  const { exitCode, stderrText } = await runExpectingExit(
    async () => ({
      status: 404,
      json: async () => ({ error: "Skill not found", hint: "Run `controller skills list` to see names." }),
    }),
    () => cli.runSkills(["list"], "http://controller.test")
  );
  assert.equal(exitCode, 1);
  assert.match(stderrText, /Skill not found\. Run `controller skills list` to see names\./);
});

test("runSkills describe prints the skill directory and supports JSON", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalWrite = process.stdout.write;
  const result = { name: "bundle", description: "d", basePath: "/tmp/skills/bundle", body: "Read references/a.md\n" };
  let output = "";
  globalThis.fetch = async () => ({ status: 200, json: async () => result });
  process.stdout.write = (chunk) => { output += String(chunk); return true; };
  try {
    await cli.runSkills(["describe", "bundle"], "http://controller.test");
    assert.match(output, /Skill directory: \/tmp\/skills\/bundle/);
    assert.match(output, /Relative paths in this skill resolve against this directory/);
    assert.match(output, /Read references\/a.md/);
    output = "";
    await cli.runSkills(["describe", "bundle", "--json"], "http://controller.test");
    assert.deepEqual(JSON.parse(output), result);
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalWrite;
  }
});

test("runIntegrations gateway fails on a 4xx without an error field", async () => {
  const cli = await loadCli();
  const { exitCode, stderrText } = await runExpectingExit(
    async () => ({ status: 400, json: async () => ({}) }),
    () => cli.runIntegrations(["call", "linear", "list_issues"], "http://controller.test")
  );
  assert.equal(exitCode, 1);
  assert.match(stderrText, /HTTP 400/);
  assert.doesNotMatch(stderrText, /HTTP undefined/);
});

test("integer flags reject non-integer values instead of sending null", async () => {
  const cli = await loadCli();
  const failNoFetch = async () => {
    throw new Error("parsing should fail before any fetch");
  };
  const cases = [
    [() => cli.parseTerminal(["snapshot", "t1", "--lines", "abc"]), /terminal snapshot --lines must be a positive integer \(got "abc"\)/],
    [() => cli.parseTerminal(["snapshot", "t1", "--lines", "0"]), /--lines must be a positive integer/],
    [() => cli.parseMemory(["search", "deploy", "--limit", "1.5"]), /memory search --limit must be a positive integer/],
    [
      () => cli.parseSchedules(["add", "--worktree", "wt-1", "--prompt", "hi", "--on-day", "7"]),
      /schedules add --on-day must be an integer between 0 and 6/,
    ],
  ];
  for (const [fn, message] of cases) {
    const { exitCode, stderrText } = await runExpectingExit(failNoFetch, fn);
    assert.equal(exitCode, 1);
    assert.match(stderrText, message);
  }
  assert.deepEqual(cli.parseTerminal(["snapshot", "t1", "--lines", "25"]), {
    action: "snapshot",
    params: { terminalId: "t1", lines: 25 },
  });
});

// ---------------------------------------------------------------------------
// worktrees + sessions CLI parsers (issue #190)
// ---------------------------------------------------------------------------

test("parseWorktrees maps list/create/delete to the right actions", async () => {
  const cli = await loadCli();
  assert.deepEqual(
    cli.parseWorktrees(["list", "demo"]),
    { project: "demo", action: "list" }
  );
  assert.deepEqual(
    cli.parseWorktrees(["create", "demo", "--name", "issue-190", "--branch", "feat-190", "--base", "main"]),
    {
      project: "demo",
      action: "create",
      body: { name: "issue-190", branch: "feat-190", baseBranch: "main" },
    }
  );
  assert.deepEqual(
    cli.parseWorktrees(["delete", "demo", "wt-123"]),
    { project: "demo", action: "delete", worktreeId: "wt-123" }
  );
});

test("parseWorktrees create rejects an unknown flag (issue #306)", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () =>
        cli.parseWorktrees([
          "create",
          "demo",
          "--name",
          "wt-1",
          "--frobnicate",
          "yes",
        ]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /Unknown flag for worktrees create/);
  assert.match(stderrText, /--frobnicate/);
  assert.match(stderrText, /--name/);
});

// ---------------------------------------------------------------------------
// project resolution: cwd-based fallback (sessions struggled to find the
// project when they didn't know its name — this lets the CLI resolve the
// project that owns the agent's shell `cwd` instead of requiring an id/name).
// ---------------------------------------------------------------------------

test("parseWorktrees accepts a missing <project> (resolved later from cwd)", async () => {
  const cli = await loadCli();
  assert.deepEqual(
    cli.parseWorktrees(["list"]),
    { project: "", action: "list" }
  );
  // When the user skips the <project> positional, the next token (a
  // flag) is the parser's signal that the project was omitted. The
  // run path then resolves the project from cwd via `resolveProjectId`.
  assert.deepEqual(
    cli.parseWorktrees(["create", "--name", "issue-1"]),
    { project: "", action: "create", body: { name: "issue-1" } }
  );
  // Supplying a project explicitly still works exactly as before.
  assert.deepEqual(
    cli.parseWorktrees(["create", "demo", "--name", "issue-1"]),
    { project: "demo", action: "create", body: { name: "issue-1" } }
  );
});

test("parseSessions accepts a missing <project> (resolved later from cwd)", async () => {
  const cli = await loadCli();
  const parsed = cli.parseSessions([
    "start",
    "--worktree",
    "wt-123",
    "Implement the project-mgmt block",
  ]);
  assert.equal(parsed.project, "");
  assert.equal(parsed.action, "start");
  assert.equal(parsed.body.worktreeId, "wt-123");
  assert.equal(parsed.body.message, "Implement the project-mgmt block");
});

test("parseSchedules accepts a missing <project> on list and add", async () => {
  const cli = await loadCli();
  assert.equal(cli.parseSchedules(["list"]).project, "");
  assert.equal(cli.parseSchedules(["list", "--enabled-only"]).project, "");
  const add = cli.parseSchedules([
    "add",
    "--worktree",
    "wt-1",
    "--prompt",
    "morning health check",
    "--at",
    "2026-06-26T08:00:00.000Z",
  ]);
  assert.equal(add.project, "");
  assert.equal(add.action, "add");
});

// ---------------------------------------------------------------------------
// memory CLI parser (issue #350)
// ---------------------------------------------------------------------------

test("parseMemory maps list/read/write/pin to action payloads", async () => {
  const cli = await loadCli();
  // `list` defaults to global scope; --scope switches it.
  const list = cli.parseMemory(["list"]);
  assert.equal(list.action, "list");
  assert.equal(list.scope, "global");
  const listProject = cli.parseMemory(["list", "--scope", "project", "--include-pinned"]);
  assert.equal(listProject.scope, "project");
  assert.equal(listProject.includePinned, true);
  // --scope <projectId> passes the project id through.
  const listScoped = cli.parseMemory(["list", "--scope", "p-1"]);
  assert.equal(listScoped.scope, "project");
  assert.equal(listScoped.projectId, "p-1");
  // `read`/`write`/`pinned`/`pin` keep <scope> as a positional.
  const read = cli.parseMemory(["read", "global", "deploy-via-gh"]);
  assert.equal(read.action, "read");
  assert.equal(read.scope, "global");
  assert.equal(read.slug, "deploy-via-gh");
  const write = cli.parseMemory(["write", "global", "deploy-via-gh", "--content", "use GH action"]);
  assert.equal(write.action, "write");
  assert.equal(write.body.contentFlag, "use GH action");
  // `search` puts the query first; --scope is a flag (default global).
  const search = cli.parseMemory(["search", "deploy"]);
  assert.equal(search.action, "search");
  assert.equal(search.query, "deploy");
  const searchProject = cli.parseMemory(["search", "deploy", "--scope", "p-1", "--limit", "5"]);
  assert.equal(searchProject.scope, "project");
  assert.equal(searchProject.projectId, "p-1");
  assert.equal(searchProject.limit, 5);
  assert.equal(searchProject.query, "deploy");
  const pinned = cli.parseMemory(["pinned", "global"]);
  assert.equal(pinned.action, "pinned");
  const pin = cli.parseMemory(["pin", "global", "--content", "always-injected"]);
  assert.equal(pin.action, "pin");
  assert.equal(pin.body.contentFlag, "always-injected");
});

test("parseMemory rejects unknown scopes and missing slugs", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  process.exit = (code) => { exitCode = code; throw new Error("__exit__"); };
  process.stderr.write = () => true;
  try {
    await assert.rejects(async () => cli.parseMemory(["read", "weird", "slug"]), /__exit__/);
    assert.equal(exitCode, 1);
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  // Missing slug for read
  const originalExit2 = process.exit;
  const originalStderr2 = process.stderr.write.bind(process.stderr);
  let exitCode2 = null;
  process.exit = (code) => { exitCode2 = code; throw new Error("__exit__"); };
  process.stderr.write = () => true;
  try {
    await assert.rejects(async () => cli.parseMemory(["read", "global"]), /__exit__/);
    assert.equal(exitCode2, 1);
  } finally {
    process.exit = originalExit2;
    process.stderr.write = originalStderr2;
  }
});

test("parseMemory write requires --content or --content-file", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  process.exit = (code) => { exitCode = code; throw new Error("__exit__"); };
  process.stderr.write = () => true;
  try {
    await assert.rejects(
      async () => cli.parseMemory(["write", "global", "slug"]),
      /__exit__/
    );
    assert.equal(exitCode, 1);
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
});

test("runMemory list hits GET /api/memory with the scope/projectId params", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  let captured = null;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    // Project-scope calls resolve the projectId via cwd before hitting
    // /api/memory (PR review, P2). Stub the project list so the
    // resolver returns the same id the test passed in.
    if (u.includes("/api/projects")) {
      return { status: 200, json: async () => [{ id: "p-1", name: "p-1" }] };
    }
    captured = { url: u, init };
    return {
      status: 200,
      json: async () => ({ entries: [{ slug: "x", scope: "global", preview: "p", mtimeMs: 1 }] }),
    };
  };
  try {
    await cli.runMemory(["list", "--scope", "project", "--project", "p-1", "--include-pinned"], "http://controller.test");
    assert.match(captured.url, /\/api\/memory\?/);
    assert.match(captured.url, /scope=project/);
    assert.match(captured.url, /projectId=p-1/);
    assert.match(captured.url, /includePinned=1/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("runMemory write PUTs to /api/memory/<scope>/<slug>", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  let captured = null;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), init };
    return { status: 200, json: async () => ({ ok: true }) };
  };
  try {
    await cli.runMemory(["write", "global", "deploy", "--content", "use GH"], "http://controller.test");
    assert.equal(captured.init.method, "PUT");
    assert.match(captured.url, /\/api\/memory\/global\/deploy/);
    const body = JSON.parse(captured.init.body);
    assert.equal(body.content, "use GH");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("runMemory search GETs the search endpoint with the query", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  let captured = null;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), init };
    return { status: 200, json: async () => ({ results: [] }) };
  };
  try {
    await cli.runMemory(["search", "deploy", "--limit", "5"], "http://controller.test");
    assert.match(captured.url, /\/api\/memory\/global\/search\?/);
    assert.match(captured.url, /query=deploy/);
    assert.match(captured.url, /limit=5/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("parseMemory accepts 'project' as a positional <scope> for read/write/pin/pinned (PR review, P1)", async () => {
  const cli = await loadCli();
  // The original code only allowed 'global' positionally; valid
  // project-scope calls (the documented form per the issue spec)
  // exited with "Unknown memory command" before making a request.
  const read = cli.parseMemory(["read", "project", "conventions", "--project", "p-1"]);
  assert.equal(read.action, "read");
  assert.equal(read.scope, "project");
  assert.equal(read.slug, "conventions");
  assert.equal(read.projectId, "p-1");

  const write = cli.parseMemory(["write", "project", "conventions", "--content", "x", "--project", "p-1"]);
  assert.equal(write.scope, "project");
  assert.equal(write.body.contentFlag, "x");

  const pinned = cli.parseMemory(["pinned", "project", "--project", "p-1"]);
  assert.equal(pinned.action, "pinned");
  assert.equal(pinned.scope, "project");

  const pin = cli.parseMemory(["pin", "project", "--content", "x", "--project", "p-1"]);
  assert.equal(pin.action, "pin");
  assert.equal(pin.scope, "project");
  assert.equal(pin.body.contentFlag, "x");
});

test("parseMemory accepts --content=- as a stdin sentinel (PR review, P2)", async () => {
  const cli = await loadCli();
  // `expandEqualsForm` should split `--content=-` into two tokens so
  // `flagValue` sees the literal `-` as the value, which `readMemoryContent`
  // then resolves from stdin (matches the `--scheme-secret=-` idiom).
  const write = cli.parseMemory([
    "write", "global", "long-note", "--content=-", "--project", "p-1",
  ]);
  assert.equal(write.body.contentFlag, "-");
  // `--content -` (space form) should also resolve to the stdin sentinel
  // so the documented form from the skill body works in both shapes.
  const writeSpace = cli.parseMemory([
    "write", "global", "long-note", "--content", "-", "--project", "p-1",
  ]);
  assert.equal(writeSpace.body.contentFlag, "-");
});

test("parseMemory accepts --content=- as a stdin sentinel (PR review, P2)", async () => {
  const cli = await loadCli();
  // `expandEqualsForm` should split `--content=-` into two tokens so
  // `flagValue` sees the literal `-` as the value, which `readMemoryContent`
  // then resolves from stdin (matches the `--scheme-secret=-` idiom).
  const write = cli.parseMemory([
    "write", "global", "long-note", "--content=-", "--project", "p-1",
  ]);
  assert.equal(write.body.contentFlag, "-");
  // `--content -` (space form) should also resolve to the stdin sentinel
  // so the documented form from the skill body works in both shapes.
  const writeSpace = cli.parseMemory([
    "write", "global", "long-note", "--content", "-", "--project", "p-1",
  ]);
  assert.equal(writeSpace.body.contentFlag, "-");
});

// (The end-to-end stdin read happens inside `readMemoryContent`, which
// reads from `process.stdin` directly. The Node test runner doesn't let
// us replace `process.stdin` with a stub Readable, so the unit-level
// coverage here is the parser-shape test above; the run-time branch
// is exercised by manual use of the `--content=-` form.)

test("runMemory resolves omitted --project from cwd for project-scope calls (PR review, P2)", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const fetchedUrls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    fetchedUrls.push(u);
    // First the cwd-based project lookup, then the project-scoped list.
    if (u.endsWith("/api/projects") || u.includes("/api/projects?cwd=")) {
      return { status: 200, json: async () => ({ project: { id: "cwd-1", name: "cwd" } }) };
    }
    return {
      status: 200,
      json: async () => ({ entries: [{ slug: "x", scope: "project", projectId: "cwd-1", preview: "p", mtimeMs: 1 }] }),
    };
  };
  try {
    // The user runs `controller memory list --scope project` with no
    // --project; the CLI should resolve the project from cwd and
    // send the request with that projectId.
    await cli.runMemory(["list", "--scope", "project"], "http://controller.test");
    assert.ok(
      fetchedUrls.some((u) => u.includes("/api/projects?cwd=")),
      "expected a cwd-based project lookup"
    );
    assert.ok(
      fetchedUrls.some((u) => u.includes("projectId=cwd-1")),
      "expected the resolved projectId to be sent on the /api/memory call"
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("resolveProjectId resolves <project> by id", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.equal(String(url), "http://controller.test/api/projects");
    return { status: 200, json: async () => [{ id: "proj-uuid-1", name: "demo" }] };
  };
  try {
    const id = await cli.resolveProjectId("http://controller.test", "proj-uuid-1");
    assert.equal(id, "proj-uuid-1");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("resolveProjectId resolves <project> by name", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.equal(String(url), "http://controller.test/api/projects");
    return {
      status: 200,
      json: async () => [
        { id: "proj-uuid-1", name: "controller" },
        { id: "proj-uuid-2", name: "demo" },
      ],
    };
  };
  try {
    const id = await cli.resolveProjectId("http://controller.test", "demo");
    assert.equal(id, "proj-uuid-2");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("resolveProjectByCwd hits /api/projects?cwd=<cwd> and unwraps the {project} envelope", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  let captured = null;
  globalThis.fetch = async (url) => {
    captured = String(url);
    return { status: 200, json: async () => ({ project: { id: "proj-uuid-1", name: "demo" } }) };
  };
  try {
    const project = await cli.resolveProjectByCwd("http://controller.test", "/tmp/worktrees/proj-uuid-1/main");
    assert.equal(project?.id, "proj-uuid-1");
    assert.equal(project?.name, "demo");
    // The query string is URL-encoded so spaces / special chars in the
    // path don't break the roundtrip.
    assert.match(captured, /\/api\/projects\?cwd=/);
    assert.ok(captured.includes("proj-uuid-1"), `expected cwd in url, got ${captured}`);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("resolveProjectByCwd returns null when the server has no project for cwd", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ status: 200, json: async () => ({ project: null }) });
  try {
    const project = await cli.resolveProjectByCwd("http://controller.test", "/tmp/orphan");
    assert.equal(project, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("resolveProjectByCwd surfaces the underlying connection error instead of a misleading miss", async () => {
  // Regression for the agent-cli-connectivity handoff: a Codex agent
  // running under `codex exec --sandbox=workspace-write` (network
  // restricted) couldn't reach `http://localhost:4500`. The fetch
  // threw EPERM; before this fix, `resolveProjectByCwd` swallowed the
  // error and returned `null`, which `resolveProjectId` then reported
  // as "no project owns this path" — pointing the agent at the wrong
  // remediation. The CLI should instead surface the same connection
  // diagnostic `fetchProjectList` produces so the agent sees the real
  // cause (sandbox blocked the request, not a missing project).
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  globalThis.fetch = async () => {
    const error = new Error("fetch failed");
    error.cause = { code: "EPERM" };
    throw error;
  };
  try {
    await assert.rejects(
      async () => await cli.resolveProjectByCwd("http://controller.test", "/tmp/whatever"),
      /__exit__/
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /Could not reach Controller at http:\/\/controller\.test/);
  assert.match(stderrText, /EPERM/);
  // The misleading "no project owns" hint must NOT be present — that's
  // the whole point of the fix.
  assert.doesNotMatch(stderrText, /no project owns this path/i);
});

test("resolveProjectByCwd surfaces the server's HTTP error instead of a misleading miss", async () => {
  // Companion to the EPERM case above: a 5xx from the orchestrator is
  // a real server-side failure, not "no project owns this path". The
  // CLI should propagate the server's `error`/`hint` payload the same
  // way other surfaces do (issue #367).
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  globalThis.fetch = async () => ({
    status: 503,
    json: async () => ({ error: "Controller is starting", hint: "try again in a moment" }),
  });
  try {
    await assert.rejects(
      async () => await cli.resolveProjectByCwd("http://controller.test", "/tmp/whatever"),
      /__exit__/
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /Controller is starting/);
  assert.match(stderrText, /try again in a moment/);
});

test("resolveProjectId falls back to cwd when no <project> is supplied", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalCwd = process.cwd();
  // chdir into a fake worktree dir so the resolved cwd is deterministic.
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ctrl-resolve-"));
  process.chdir(dir);
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).endsWith("/api/projects")) {
      // Bare list (no `?cwd=`) shouldn't be hit when no ref is supplied.
      return { status: 200, json: async () => [{ id: "should-not-use", name: "should-not-use" }] };
    }
    if (String(url).includes("/api/projects?cwd=")) {
      return { status: 200, json: async () => ({ project: { id: "proj-from-cwd", name: "FromCwd" } }) };
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  };
  try {
    const id = await cli.resolveProjectId("http://controller.test", "");
    assert.equal(id, "proj-from-cwd");
    // Only the cwd-based endpoint was hit — the bare project list is
    // skipped when there's no ref to match against.
    assert.equal(calls.length, 1);
    assert.ok(calls[0].includes("/api/projects?cwd="), `expected cwd endpoint, got ${calls[0]}`);
  } finally {
    globalThis.fetch = originalFetch;
    process.chdir(originalCwd);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("resolveProjectId falls back to cwd when the supplied <project> doesn't match by id or name", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalCwd = process.cwd();
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).endsWith("/api/projects")) {
      // The supplied ref "wrong-name" doesn't match by id or name; the
      // CLI should fall through to the cwd-based lookup.
      return {
        status: 200,
        json: async () => [
          { id: "proj-uuid-1", name: "controller" },
          { id: "proj-uuid-2", name: "demo" },
        ],
      };
    }
    if (String(url).includes("/api/projects?cwd=")) {
      return { status: 200, json: async () => ({ project: { id: "proj-uuid-2", name: "demo" } }) };
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  };
  try {
    const id = await cli.resolveProjectId("http://controller.test", "wrong-name");
    // The cwd-resolved project wins, even though the ref didn't match.
    // This is the whole point of the fallback — the orchestrator knows
    // what project the session is in, so an agent's typo'd name
    // shouldn't make `worktrees create` fail.
    assert.equal(id, "proj-uuid-2");
    assert.equal(calls.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
    process.chdir(originalCwd);
  }
});

test("resolveProjectId surfaces the connection error from the cwd lookup instead of a misleading miss (regression for the agent-cli-connectivity handoff)", async () => {
  // The original failure: a Codex agent running under
  // `codex exec --sandbox=workspace-write` couldn't reach
  // `http://localhost:4500` (sandbox blocked the network). The cwd
  // lookup threw EPERM; before this fix, `resolveProjectByCwd`
  // swallowed it and `resolveProjectId` then reported "no project
  // owns this path", which sent the agent down the wrong path. The
  // CLI should now exit with the same connection diagnostic the
  // rest of the surfaces use, including the EPERM code.
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  globalThis.fetch = async () => {
    const error = new Error("fetch failed");
    error.cause = { code: "EPERM" };
    throw error;
  };
  try {
    await assert.rejects(
      async () => await cli.resolveProjectId("http://controller.test", ""),
      /__exit__/
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /Could not reach Controller at http:\/\/controller\.test/);
  assert.match(stderrText, /EPERM/);
  assert.match(stderrText, /CONTROLLER_SERVER_URL/);
  assert.doesNotMatch(stderrText, /no project owns this path/i);
});

test("resolveProjectId errors with a clear message when no ref and cwd is not part of any project", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  globalThis.fetch = async () => ({ status: 200, json: async () => ({ project: null }) });
  try {
    await assert.rejects(
      async () => await cli.resolveProjectId("http://controller.test", ""),
      /__exit__/
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /Could not determine the current project from cwd/);
});

test("resolveProjectId errors with the cwd context when a ref was supplied but didn't match", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/api/projects")) {
      return {
        status: 200,
        json: async () => [{ id: "proj-uuid-1", name: "controller" }],
      };
    }
    return { status: 200, json: async () => ({ project: null }) };
  };
  try {
    await assert.rejects(
      async () => await cli.resolveProjectId("http://controller.test", "wrong-name"),
      /__exit__/
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /No project matches "wrong-name"/);
  // The error should mention the cwd so the agent understands both
  // halves of the failure (bad ref AND not part of any project).
  assert.ok(
    stderrText.includes(`cwd ${process.cwd()}`),
    `expected stderr to mention cwd ${process.cwd()}, got: ${stderrText}`
  );
});

test("runWorktrees list with no <project> resolves the project from cwd", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const calls = [];
  const stdoutChunks = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes("/api/projects?cwd=")) {
      return { status: 200, json: async () => ({ project: { id: "proj-from-cwd", name: "FromCwd" } }) };
    }
    if (String(url).endsWith("/api/projects/proj-from-cwd/worktrees")) {
      return {
        status: 200,
        json: async () => [
          { id: "wt-1", name: "main", branch: "main", isMain: true, path: "/tmp/wt/main" },
        ],
      };
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  };
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runWorktrees(["list"], "http://controller.test");
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  // The cwd-based project lookup is the only project lookup, and the
  // worktree list hits the project id from that lookup.
  assert.ok(calls.some((c) => c.includes("/api/projects?cwd=")), "expected cwd lookup");
  assert.ok(calls.some((c) => c.endsWith("/api/projects/proj-from-cwd/worktrees")), "expected worktree list");
  assert.match(stdoutChunks.join(""), /wt-1  main  main  \[main\]/);
});

test("runWorktrees create with no <project> surfaces connection errors from the cwd lookup", async () => {
  // Regression for the agent-cli-connectivity handoff: `controller
  // worktrees create --name foo` (no project positional) hit
  // `resolveProjectByCwd` first; when the orchestrator was unreachable
  // (Codex exec sandbox blocking localhost:4500), the CLI used to
  // report "no project owns this path" — pointing the agent at the
  // wrong fix. The CLI must surface the connection diagnostic so the
  // user sees the real cause.
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  globalThis.fetch = async () => {
    const error = new Error("fetch failed");
    error.cause = { code: "EPERM" };
    throw error;
  };
  try {
    await assert.rejects(
      async () => await cli.runWorktrees(["create", "--name", "foo"], "http://controller.test"),
      /__exit__/
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /Could not reach Controller at http:\/\/controller\.test/);
  assert.match(stderrText, /EPERM/);
  assert.doesNotMatch(stderrText, /no project owns this path/i);
});

test("runSessions list with no <project> surfaces connection errors from the cwd lookup", async () => {
  // Companion to the worktrees-create test: `controller sessions list`
  // with no <project> goes through the same resolver, so the same
  // "no project owns this path" misleading error used to mask the
  // real connection failure. The session list must surface the
  // connection diagnostic too.
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  globalThis.fetch = async () => {
    const error = new Error("fetch failed");
    error.cause = { code: "EPERM" };
    throw error;
  };
  try {
    await assert.rejects(
      async () => await cli.runSessions(["list"], "http://controller.test"),
      /__exit__/
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /Could not reach Controller at http:\/\/controller\.test/);
  assert.match(stderrText, /EPERM/);
  assert.doesNotMatch(stderrText, /no project owns this path/i);
});

test("parseSessions maps start to a session-start payload, including the verbatim message text (issue #355)", async () => {
  const cli = await loadCli();
  // Issue #355: the message is a positional argument, not a `--message`
  // flag. Flags come after the positional in any order.
  const parsed = cli.parseSessions([
    "start",
    "demo",
    "Implement the project-mgmt block",
    "--worktree",
    "wt-123",
    "--provider",
    "codex",
    "--model",
    "gpt-5",
    "--mode",
    "plan",
    "--skill",
    "github-issues",
  ]);
  assert.equal(parsed.project, "demo");
  assert.equal(parsed.action, "start");
  assert.deepEqual(parsed.body, {
    worktreeId: "wt-123",
    message: "Implement the project-mgmt block",
    provider: "codex",
    model: "gpt-5",
    mode: "plan",
    skillName: "github-issues",
  });
});

test("parseSessions accepts the message positional in either order relative to the flags (issue #355)", async () => {
  const cli = await loadCli();
  // Form 1: flags first, message last. <project> defaults to cwd (the
  // documented message-only form).
  const flagsFirst = cli.parseSessions([
    "start",
    "--worktree",
    "wt-123",
    "look at issue 190 and implement the CLI surfaces",
  ]);
  assert.equal(flagsFirst.body.message, "look at issue 190 and implement the CLI surfaces");
  assert.equal(flagsFirst.body.worktreeId, "wt-123");
  // Form 2: message first, flags after. <project> still defaults to cwd
  // because only one bare token precedes any flag.
  const messageFirst = cli.parseSessions([
    "start",
    "look at issue 190 and implement the CLI surfaces",
    "--worktree",
    "wt-123",
  ]);
  assert.equal(messageFirst.body.message, "look at issue 190 and implement the CLI surfaces");
  assert.equal(messageFirst.body.worktreeId, "wt-123");
  // Form 3: explicit <project> + <message> before the flags. Two
  // leading bare tokens disambiguate: the first is the project and
  // the second is the message.
  const projectFirst = cli.parseSessions([
    "start",
    "demo",
    "look at issue 190 and implement the CLI surfaces",
    "--worktree",
    "wt-123",
  ]);
  assert.equal(projectFirst.project, "demo");
  assert.equal(projectFirst.body.message, "look at issue 190 and implement the CLI surfaces");
  assert.equal(projectFirst.body.worktreeId, "wt-123");
});

test("parseSessions keeps --flag-like tokens literal in the message body (issue #355)", async () => {
  const cli = await loadCli();
  // The prompt is a positional argument, so `--json` / `--help` / etc.
  // inside it stay as part of the message text — no leading-dash
  // escaping needed. <project> falls back to cwd (no project
  // positional supplied) since the message is the only bare token
  // before any flag.
  const parsed = cli.parseSessions([
    "start",
    "--worktree",
    "wt-123",
    "explain --help and run --json on the API",
  ]);
  assert.equal(parsed.body.message, "explain --help and run --json on the API");
  assert.equal(parsed.body.worktreeId, "wt-123");
});

test("parseSessions errors clearly when the message positional is missing (issue #355)", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () =>
        cli.parseSessions([
          "start",
          "--worktree",
          "wt-123",
        ]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /Missing message/);
  // The missing-message error must hint at the `--` end-of-flags
  // marker so an agent whose prompt happens to start with `--…`
  // (e.g. `--help me`) knows how to opt in.
  assert.match(stderrText, /-- /);
});

test("parseSessions accepts a message-first form when <project> is omitted (PR review, P1)", async () => {
  // Issue #355 PR review (Codex): the documented cwd-inferred form
  // `start \"<message>\" --worktree <id>` previously failed because the
  // outer parser ate the leading bare token as the optional project.
  // With the leading-bare count disambiguation, one bare token before
  // any flag is the message itself; <project> falls back to cwd.
  const cli = await loadCli();
  const parsed = cli.parseSessions([
    "start",
    "Review the PR from session sess-self-42",
    "--worktree",
    "wt-1",
    "--parent",
    "sess-self-42",
    "--title",
    "Review PR",
    "--agent",
    "claude",
  ]);
  assert.equal(parsed.project, "");
  assert.equal(parsed.action, "start");
  assert.equal(parsed.body.worktreeId, "wt-1");
  assert.equal(
    parsed.body.message,
    "Review the PR from session sess-self-42"
  );
  assert.equal(parsed.body.parentId, "sess-self-42");
  assert.equal(parsed.body.title, "Review PR");
  assert.equal(parsed.body.provider, "claude");
});

test("parseSessions rejects an explicit project + flags + bare-token form (PR review, P1)", async () => {
  // The disambiguation has a corner case: `start <bare> --worktree wt-1 \"<bare>\"`
  // is ambiguous (project vs message). With 1 leading bare token the
  // parser treats it as the message; the trailing bare token is a
  // stray positional that gets rejected. Users who want the explicit
  // project + flags + message shape should write
  // `start <project> <message> --worktree wt-1` (two leading bare
  // tokens) or use `--` to end the flag block.
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () =>
        cli.parseSessions([
          "start",
          "demo",
          "--worktree",
          "wt-123",
          "fix the thing",
        ]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /Unexpected positional argument after the message/);
});

test("parseSessions accepts a prompt that begins with `--` after the `--` end-of-flags marker (PR review, P2)", async () => {
  // Issue #355 PR review (Codex): a quoted prompt whose first chars
  // are flag-like (`\"--help me diagnose this\"`) was rejected because
  // the walker treated every `--…` token as a flag. The standard Unix
  // `--` end-of-flags marker opts into the verbatim-tail shape:
  // anything after `--` is the message, joined with spaces.
  const cli = await loadCli();
  const parsed = cli.parseSessions([
    "start",
    "--worktree",
    "wt-1",
    "--",
    "--help me diagnose this",
  ]);
  assert.equal(parsed.body.message, "--help me diagnose this");
  assert.equal(parsed.body.worktreeId, "wt-1");
});

test("parseSessions accepts multi-token prompt after `--` (PR review, P2)", async () => {
  const cli = await loadCli();
  const parsed = cli.parseSessions([
    "start",
    "--worktree",
    "wt-1",
    "--",
    "--help",
    "me",
    "diagnose",
    "this",
  ]);
  assert.equal(parsed.body.message, "--help me diagnose this");
});

test("parseSessions wake accepts a prompt that begins with `--` after `--` (PR review, P2)", async () => {
  const cli = await loadCli();
  const parsed = cli.parseSessions([
    "wake",
    "sess-1",
    "--",
    "--help me diagnose this",
  ]);
  assert.equal(parsed.action, "wake");
  assert.equal(parsed.sessionId, "sess-1");
  assert.equal(parsed.body.message, "--help me diagnose this");
});

test("parseSessions wake combines flags + `--` end-of-flags (PR review, P2)", async () => {
  const cli = await loadCli();
  const parsed = cli.parseSessions([
    "wake",
    "sess-1",
    "--delay",
    "30s",
    "--",
    "--help me diagnose this",
  ]);
  assert.equal(parsed.body.delay, "30s");
  assert.equal(parsed.body.message, "--help me diagnose this");
});

test("parseSessions rejects a stray `--` after the message positional (PR review, P2)", async () => {
  // Only one positional (the message) is allowed. Putting `--` after
  // a positional is a stray token, not a flag, and gets rejected by
  // the same "Unexpected positional argument after the message" guard
  // that catches other bare tokens after the message.
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () =>
        cli.parseSessions([
          "start",
          "--worktree",
          "wt-1",
          "fix the thing",
          "--",
          "more text",
        ]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /Unexpected positional argument after the message/);
});

test("parseSessions rejects --flag=value shorthand on sessions start (issue #355)", async () => {
  const cli = await loadCli();
  // The positional parser deliberately doesn't expand `--flag=value` —
  // the unknown-flag check should reject it, the same as before. This
  // closes the dual-syntax ambiguity class: only `--flag value` is
  // accepted, and only a single space separator.
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () =>
        cli.parseSessions([
          "start",
          "demo",
          "--worktree=wt-123",
          "hi",
        ]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /--worktree=wt-123/);
});

test("parseSessions rejects a stray trailing flag-pair after the message positional (issue #355)", async () => {
  // The new positional shape forbids a second positional: anything after
  // the message must be a `--flag value` pair. A bare `--provider` after
  // the message would be flagged as unknown — closing the issue's
  // "post-message flag guard" with a clearer error and the same
  // `Unknown flag` umbrella used elsewhere.
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    // Wrap in an async fn so the synchronous throw surfaces as a
    // rejection that `assert.rejects` can capture. Issue #355 forbids
    // a second positional: `--bogus` after the message positional is a
    // bare token, not a flag pair, and gets rejected by the unknown-
    // flag guard.
    await assert.rejects(
      async () =>
        cli.parseSessions([
          "start",
          "--worktree",
          "wt-123",
          "hi",
          "--bogus",
        ]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  // The error must name the offending token so the caller can fix it.
  assert.match(stderrText, /Unknown flag for sessions start/);
  assert.match(stderrText, /--bogus/);
});

test("parseSessions rejects an unknown flag with a clear error listing valid flags (issue #306)", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () =>
        cli.parseSessions([
          "start",
          "--worktree",
          "wt-1",
          "--frobnicate",
          "yes",
          "hi",
        ]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /Unknown flag for sessions start/);
  assert.match(stderrText, /--frobnicate/);
  // The error must list the valid flags so the caller can fix the typo
  // without reading the source.
  assert.match(stderrText, /--provider/);
  assert.match(stderrText, /--agent/);
});

test("sessions start parses an inactivity timeout for persistence (issue #463)", async () => {
  const cli = await loadCli();
  const parsed = cli.parseSessions([
    "start", "Fix the issue", "--worktree", "wt-1",
    "--inactivity-timeout", "20m",
  ]);
  assert.equal(parsed.body.agentInactivityTimeoutMs, 20 * 60 * 1000);
  const maximum = cli.parseSessions([
    "start", "Fix the issue", "--worktree", "wt-1",
    "--inactivity-timeout", "2147483647ms",
  ]);
  assert.equal(maximum.body.agentInactivityTimeoutMs, 2_147_483_647);
});

test("sessions start rejects invalid inactivity durations (issue #463)", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let stderrText = "";
  process.exit = () => { throw new Error("__exit__"); };
  process.stderr.write = (chunk) => { stderrText += String(chunk); return true; };
  try {
    for (const duration of ["0m", "1.5m", "2147483648ms", "1000h", "999999999999999h", "wat"]) {
      await assert.rejects(async () => cli.parseSessions([
        "start", "Fix", "--worktree", "wt-1",
        "--inactivity-timeout", duration,
      ]), /__exit__/);
    }
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.match(stderrText, /requires a positive duration/);
});

test("parseSessions accepts --agent as an alias of --provider (issue #306, #355)", async () => {
  const cli = await loadCli();
  const parsed = cli.parseSessions([
    "start",
    "--worktree",
    "wt-1",
    "--agent",
    "claude",
    "hi",
  ]);
  assert.equal(parsed.body.provider, "claude");
  assert.equal(parsed.body.worktreeId, "wt-1");
  assert.equal(parsed.body.message, "hi");
});

test("parseSessions accepts --agent and --provider when they agree (issue #306, #355)", async () => {
  const cli = await loadCli();
  const parsed = cli.parseSessions([
    "start",
    "--worktree",
    "wt-1",
    "--agent",
    "claude",
    "--provider",
    "claude",
    "hi",
  ]);
  assert.equal(parsed.body.provider, "claude");
});

test("parseSessions rejects --agent and --provider when they disagree (issue #306)", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () =>
        cli.parseSessions([
          "start",
          "--worktree",
          "wt-1",
          "--agent",
          "claude",
          "--provider",
          "codex",
          "hi",
        ]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /--provider/);
  assert.match(stderrText, /--agent/);
  assert.match(stderrText, /disagree/);
});

test("runWorktrees delete sends DELETE and reports success", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const calls = [];
  const stdoutChunks = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/api/projects")) {
      return {
        status: 200,
        json: async () => [{ id: "proj-uuid-2", name: "demo" }],
      };
    }
    if (
      String(url).endsWith("/api/projects/proj-uuid-2/worktrees/wt-123")
    ) {
      return {
        status: 200,
        // Empty body is a valid success shape for DELETE.
        text: async () => "",
      };
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  };
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runWorktrees(["delete", "demo", "wt-123"], "http://controller.test");
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  const deleteCall = calls.find(
    (c) => c.url === "http://controller.test/api/projects/proj-uuid-2/worktrees/wt-123"
  );
  assert.ok(deleteCall, "expected a request to the worktree delete endpoint");
  // The server registers DELETE for this route; POST would 404.
  assert.equal(deleteCall.init.method, "DELETE");
  assert.match(stdoutChunks.join(""), /Deleted worktree\./);
});

test("runWorktrees list resolves project names to ids and prints one row per worktree", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const calls = [];
  const stdoutChunks = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/api/projects")) {
      return {
        status: 200,
        json: async () => [
          { id: "proj-uuid-1", name: "controller" },
          { id: "proj-uuid-2", name: "demo" },
        ],
      };
    }
    if (String(url).endsWith("/api/projects/proj-uuid-2/worktrees")) {
      return {
        status: 200,
        json: async () => [
          {
            id: "wt-1",
            name: "main",
            branch: "main",
            isMain: true,
            path: "/tmp/worktrees/proj-uuid-2/main",
            portOffset: 0,
          },
          {
            id: "wt-2",
            name: "issue-190",
            branch: "issue-190",
            isMain: false,
            path: "/tmp/worktrees/proj-uuid-2/issue-190",
            setupExitCode: 0,
          },
        ],
      };
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  };
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runWorktrees(["list", "demo"], "http://controller.test");
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  // First call lists projects (to resolve name -> id), then the worktree list.
  assert.equal(calls[0].url, "http://controller.test/api/projects");
  assert.equal(calls[1].url, "http://controller.test/api/projects/proj-uuid-2/worktrees");
  const out = stdoutChunks.join("");
  assert.match(out, /wt-1  main  main  \[main\]/);
  assert.match(out, /wt-2  issue-190  issue-190  setup=ok/);
});

test("runSessions start POSTs to the new sessions endpoint and prints the URL", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const calls = [];
  const stdoutChunks = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/api/projects")) {
      return {
        status: 200,
        json: async () => [{ id: "proj-uuid-1", name: "controller" }],
      };
    }
    return {
      status: 200,
      json: async () => ({
        sessionId: "sess-xyz",
        url: "controller://project/proj-uuid-1/worktree/wt-1/session/sess-xyz",
      }),
    };
  };
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runSessions(
      [
        "start",
        "controller",
        "work on issue 190",
        "--worktree",
        "wt-1",
        "--inactivity-timeout",
        "20m",
      ],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  const sessionCall = calls.find((c) => c.url.endsWith("/api/projects/proj-uuid-1/sessions"));
  assert.ok(sessionCall, "expected a POST to /api/projects/:projectId/sessions");
  const body = JSON.parse(sessionCall.init.body);
  assert.equal(body.cwd, process.cwd());
  assert.equal(body.worktreeId, "wt-1");
  assert.equal(body.message, "work on issue 190");
  assert.equal(body.agentInactivityTimeoutMs, 20 * 60 * 1000);
  const out = stdoutChunks.join("");
  assert.match(out, /Started session sess-xyz/);
  assert.match(out, /controller:\/\/project\/proj-uuid-1\/worktree\/wt-1\/session\/sess-xyz/);
});

// --- sessions wake (issue #339) ---

test("parseSessions wake builds a wake payload with --delay (issue #355)", async () => {
  const cli = await loadCli();
  // Issue #355: the message is a positional argument. It can come
  // before or after the wake-specific flags.
  const parsed = cli.parseSessions([
    "wake",
    "sess-abc",
    "--delay",
    "30s",
    "Check `gh pr checks 42`",
  ]);
  assert.equal(parsed.action, "wake");
  assert.equal(parsed.sessionId, "sess-abc");
  assert.equal(parsed.body.message, "Check `gh pr checks 42`");
  assert.equal(parsed.body.delay, "30s");
  assert.equal(parsed.body.runAtIso, undefined);
});

test("parseSessions wake accepts the message positional before or after the flags (issue #355)", async () => {
  const cli = await loadCli();
  // Form 1: flags first, message last.
  const flagsFirst = cli.parseSessions([
    "wake",
    "sess-abc",
    "--delay",
    "30s",
    "ring in the new year",
  ]);
  assert.equal(flagsFirst.body.message, "ring in the new year");
  assert.equal(flagsFirst.body.delay, "30s");
  // Form 2: message first, flags after.
  const messageFirst = cli.parseSessions([
    "wake",
    "sess-abc",
    "ring in the new year",
    "--delay",
    "30s",
  ]);
  assert.equal(messageFirst.body.message, "ring in the new year");
  assert.equal(messageFirst.body.delay, "30s");
});

test("parseSessions wake accepts --run-at and rejects combining --delay with --run-at (issue #355)", async () => {
  const cli = await loadCli();
  const parsed = cli.parseSessions([
    "wake",
    "sess-abc",
    "--run-at",
    "2026-12-31T23:59:59.000Z",
    "ring in the new year",
  ]);
  assert.equal(parsed.body.runAtIso, "2026-12-31T23:59:59.000Z");
  assert.equal(parsed.body.delay, undefined);

  // Mutually exclusive: a CLI user shouldn't be able to combine them.
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () =>
        cli.parseSessions([
          "wake",
          "sess-abc",
          "--delay",
          "30s",
          "--run-at",
          "2026-12-31T23:59:59.000Z",
          "x",
        ]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /--delay and --run-at are mutually exclusive/);
});

test("parseSessions wake requires sessionId (issue #355)", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () =>
        cli.parseSessions([
          "wake",
        ]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /sessions wake requires a sessionId/);
});

test("parseSessions wake errors clearly when the message positional is missing (issue #355)", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () =>
        cli.parseSessions([
          "wake",
          "sess-abc",
          "--delay",
          "30s",
        ]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /Missing message/);
});

test("parseSessions wake accepts --agent alias for --provider (issue #355)", async () => {
  const cli = await loadCli();
  const parsed = cli.parseSessions([
    "wake",
    "sess-abc",
    "--agent",
    "claude",
    "hi",
  ]);
  assert.equal(parsed.body.provider, "claude");
});

test("runSessions wake POSTs to the per-session wake endpoint", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const calls = [];
  const stdoutChunks = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    // `runSessions wake` resolves the project from cwd first (matching
    // the other actions), then posts to the per-session wake endpoint.
    // Stub both shapes so the action runs cleanly.
    if (String(url).includes("/api/projects?cwd=")) {
      return {
        status: 200,
        json: async () => ({ project: { id: "proj-from-cwd", name: "FromCwd" } }),
      };
    }
    return {
      status: 201,
      json: async () => ({
        message: {
          id: "wake-1",
          runAt: "2026-06-26T08:00:30.000Z",
        },
      }),
    };
  };
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runSessions(
      [
        "wake",
        "sess-abc",
        "--delay",
        "30s",
        "Check CI",
      ],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  const wakeCall = calls.find((c) =>
    c.url.endsWith("/api/sessions/sess-abc/wake")
  );
  assert.ok(wakeCall, "expected a POST to the per-session wake endpoint");
  assert.equal(wakeCall.init.method, "POST");
  const body = JSON.parse(wakeCall.init.body);
  assert.equal(body.message, "Check CI");
  assert.equal(body.delay, "30s");
  const out = stdoutChunks.join("");
  assert.match(out, /Enqueued wake wake-1/);
  assert.match(out, /runs at 2026-06-26T08:00:30.000Z/);
});

test("parseSessions wake resolves 'self' via $CONTROLLER_SESSION_ID (issue #339, #375)", async () => {
  // The agent preamble teaches `wake <self> "..." --delay 30s` (issue
  // #339); before the fix in #375 the parser forwarded the literal
  // string "self" to the server, which answered `Session not found.`.
  // After the fix the value routes through `resolveParentFlag` like
  // `start --parent self` / `children self` / `branch self` already
  // do.
  const cli = await loadCli();
  const savedEnv = process.env.CONTROLLER_SESSION_ID;
  process.env.CONTROLLER_SESSION_ID = "sess-self-wake";
  try {
    const parsed = cli.parseSessions([
      "wake",
      "self",
      "--delay",
      "30s",
      "check CI",
    ]);
    assert.equal(parsed.action, "wake");
    assert.equal(parsed.sessionId, "sess-self-wake");
    assert.equal(parsed.body.message, "check CI");
    assert.equal(parsed.body.delay, "30s");
  } finally {
    if (savedEnv === undefined) delete process.env.CONTROLLER_SESSION_ID;
    else process.env.CONTROLLER_SESSION_ID = savedEnv;
  }
});

test("parseSessions wake surfaces a clear error when 'self' has no env var (issue #375)", async () => {
  // Without $CONTROLLER_SESSION_ID the agent should see a clear
  // client-side error pointing at `controller sessions list`, not the
  // server-side `Session not found.` that the previous behavior
  // produced.
  const cli = await loadCli();
  const savedEnv = process.env.CONTROLLER_SESSION_ID;
  delete process.env.CONTROLLER_SESSION_ID;
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () => cli.parseSessions(["wake", "self", "check CI"]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
    if (savedEnv !== undefined) process.env.CONTROLLER_SESSION_ID = savedEnv;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /sessions wake/);
  assert.match(stderrText, /CONTROLLER_SESSION_ID/);
  assert.match(stderrText, /controller sessions list/);
});

test("parseSessions wake passes an explicit session id through unchanged (issue #375)", async () => {
  // `self` is the only string substitution; any other value must be
  // forwarded verbatim so the server can use it directly.
  const cli = await loadCli();
  const parsed = cli.parseSessions([
    "wake",
    "sess-explicit",
    "hi",
  ]);
  assert.equal(parsed.sessionId, "sess-explicit");
});

// --- sessions goal (issue #339) ---

test("parseGoal set builds a goal payload with --condition and --max-turns", async () => {
  const cli = await loadCli();
  const parsed = cli.parseGoal([
    "set",
    "sess-abc",
    "--condition",
    "all CI checks pass",
    "--max-turns",
    "5",
  ]);
  assert.equal(parsed.action, "set");
  assert.equal(parsed.sessionId, "sess-abc");
  assert.equal(Object.hasOwn(parsed, "project"), false);
  assert.equal(parsed.body.action, "set");
  assert.equal(parsed.body.condition, "all CI checks pass");
  assert.equal(parsed.body.maxTurns, 5);
});

test("parseGoal set rejects a missing --condition", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () => cli.parseGoal(["set", "sess-abc", "--max-turns", "5"]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /requires --condition/);
});

test("parseGoal set rejects a non-positive --max-turns", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = () => true;
  try {
    await assert.rejects(
      async () =>
        cli.parseGoal([
          "set",
          "sess-abc",
          "--condition",
          "x",
          "--max-turns",
          "0",
        ]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
});

test("parseGoal clear builds an action=clear payload", async () => {
  const cli = await loadCli();
  const parsed = cli.parseGoal(["clear", "sess-abc"]);
  assert.equal(parsed.action, "clear");
  assert.equal(parsed.sessionId, "sess-abc");
  assert.equal(Object.hasOwn(parsed, "project"), false);
  assert.equal(parsed.body.action, "clear");
});

test("parseGoal show reads via GET on the per-session goal endpoint", async () => {
  const cli = await loadCli();
  const parsed = cli.parseGoal(["show", "sess-abc"]);
  assert.equal(parsed.action, "show");
  assert.equal(parsed.sessionId, "sess-abc");
  assert.equal(Object.hasOwn(parsed, "project"), false);
});

test("parseGoal rejects a project prefix on set, clear, and show", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write;
  let stderrText = "";
  process.exit = () => { throw new Error("__exit__"); };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    for (const [command, args] of [
      ["set", ["MyProject", "sess-abc", "--condition", "ci"]],
      ["clear", ["MyProject", "sess-abc"]],
      ["show", ["MyProject", "sess-abc"]],
    ]) {
      stderrText = "";
      assert.throws(() => cli.parseGoal([command, ...args]), /__exit__/);
      assert.match(stderrText, new RegExp(`sessions goal ${command}: unexpected positional argument "sess-abc"`));
    }
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
});

test("runGoal set PUTs the goal payload and prints the condition", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const calls = [];
  const stdoutChunks = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return {
      status: 201,
      json: async () => ({
        goal: {
          sessionId: "sess-abc",
          condition: "all CI checks pass",
          maxTurns: 5,
          turnsEvaluated: 0,
          setAt: "2026-06-26T08:00:00.000Z",
        },
      }),
    };
  };
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runGoal(
      ["set", "sess-abc", "--condition", "all CI checks pass", "--max-turns", "5"],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  const setCall = calls.find((c) =>
    c.url.endsWith("/api/sessions/sess-abc/goal")
  );
  assert.ok(setCall, "expected a request to the goal endpoint");
  assert.equal(setCall.init.method, "PUT");
  const body = JSON.parse(setCall.init.body);
  assert.equal(body.action, "set");
  assert.equal(body.condition, "all CI checks pass");
  assert.equal(body.maxTurns, 5);
  const out = stdoutChunks.join("");
  assert.match(out, /Goal set/);
  assert.match(out, /all CI checks pass/);
});

test("runGoal clear PUTs an action=clear payload", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const calls = [];
  const stdoutChunks = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return { status: 200, json: async () => ({ goal: null }) };
  };
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runGoal(["clear", "sess-abc"], "http://controller.test");
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  const call = calls.find((c) =>
    c.url.endsWith("/api/sessions/sess-abc/goal")
  );
  assert.ok(call, "expected a request to the goal endpoint");
  assert.equal(call.init.method, "PUT");
  const body = JSON.parse(call.init.body);
  assert.equal(body.action, "clear");
  const out = stdoutChunks.join("");
  assert.match(out, /Goal cleared/);
});

test("runGoal show GETs the goal endpoint and prints the fields", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const stdoutChunks = [];
  globalThis.fetch = async () => ({
    status: 200,
    json: async () => ({
      goal: {
        sessionId: "sess-abc",
        condition: "all checks pass",
        maxTurns: 5,
        turnsEvaluated: 2,
        lastReason: "still going",
        setAt: "2026-06-26T08:00:00.000Z",
      },
    }),
  });
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runGoal(["show", "sess-abc"], "http://controller.test");
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  const out = stdoutChunks.join("");
  assert.match(out, /condition="all checks pass"/);
  assert.match(out, /maxTurns=5/);
  assert.match(out, /turnsEvaluated=2/);
  assert.match(out, /lastReason="still going"/);
});

test("sessions queue resolves self and lists or removes entries by ID", async () => {
  const cli = await loadCli();
  const previousId = process.env.CONTROLLER_SESSION_ID;
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write;
  const calls = [];
  const output = [];
  process.env.CONTROLLER_SESSION_ID = "feature-session";
  process.stdout.write = (chunk) => { output.push(String(chunk)); return true; };
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method ?? "GET" });
    return { status: 200, text: async () => JSON.stringify({ ok: true }), json: async () => init?.method === "DELETE"
      ? { ok: true }
      : { queue: [{ id: "msg-1", origin: "monitor", runAt: "2026-11-01T00:00:00.000Z", text: "check CI", visibleText: "check CI" }] } };
  };
  try {
    assert.deepEqual(cli.parseQueue(["list", "self", "--json"]), {
      action: "list", sessionId: "feature-session", json: true,
    });
    await cli.runSessions(["queue", "list", "self"], "http://controller.test");
    assert.match(output.join(""), /msg-1  origin=monitor  runAt=2026-11-01T00:00:00.000Z  "check CI"/);
    output.length = 0;
    await cli.runQueue(["list", "self", "--json"], "http://controller.test");
    assert.equal(JSON.parse(output.join(""))[0].id, "msg-1");
    await cli.runQueue(["remove", "self", "msg-1"], "http://controller.test");
    assert.deepEqual(calls.map((call) => call.method), ["GET", "GET", "DELETE"]);
    assert.ok(calls.every((call) => call.url.includes("/api/sessions/feature-session/queue")));
  } finally {
    if (previousId === undefined) delete process.env.CONTROLLER_SESSION_ID;
    else process.env.CONTROLLER_SESSION_ID = previousId;
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
});

test("parseGoal set resolves 'self' via $CONTROLLER_SESSION_ID (issue #339, #375)", async () => {
  // The agent preamble teaches `goal set <self> --condition "..."`
  // (issue #339); the parser used to forward the literal "self" to
  // the server (issue #375). After the fix the value flows through
  // `resolveParentFlag`.
  const cli = await loadCli();
  const savedEnv = process.env.CONTROLLER_SESSION_ID;
  process.env.CONTROLLER_SESSION_ID = "sess-self-goal";
  try {
    const parsed = cli.parseGoal([
      "set",
      "self",
      "--condition",
      "all checks pass",
      "--max-turns",
      "5",
    ]);
    assert.equal(parsed.action, "set");
    assert.equal(parsed.sessionId, "sess-self-goal");
    assert.equal(parsed.body.condition, "all checks pass");
    assert.equal(parsed.body.maxTurns, 5);
  } finally {
    if (savedEnv === undefined) delete process.env.CONTROLLER_SESSION_ID;
    else process.env.CONTROLLER_SESSION_ID = savedEnv;
  }
});

test("parseGoal set surfaces a clear error when 'self' has no env var (issue #375)", async () => {
  const cli = await loadCli();
  const savedEnv = process.env.CONTROLLER_SESSION_ID;
  delete process.env.CONTROLLER_SESSION_ID;
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () =>
        cli.parseGoal(["set", "self", "--condition", "x"]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
    if (savedEnv !== undefined) process.env.CONTROLLER_SESSION_ID = savedEnv;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /sessions goal set/);
  assert.match(stderrText, /CONTROLLER_SESSION_ID/);
  assert.match(stderrText, /controller sessions list/);
});

test("parseGoal clear resolves 'self' via $CONTROLLER_SESSION_ID (issue #375)", async () => {
  const cli = await loadCli();
  const savedEnv = process.env.CONTROLLER_SESSION_ID;
  process.env.CONTROLLER_SESSION_ID = "sess-self-clear";
  try {
    const parsed = cli.parseGoal(["clear", "self"]);
    assert.equal(parsed.action, "clear");
    assert.equal(parsed.sessionId, "sess-self-clear");
    assert.equal(parsed.body.action, "clear");
  } finally {
    if (savedEnv === undefined) delete process.env.CONTROLLER_SESSION_ID;
    else process.env.CONTROLLER_SESSION_ID = savedEnv;
  }
});

test("parseGoal show resolves 'self' via $CONTROLLER_SESSION_ID (issue #375)", async () => {
  const cli = await loadCli();
  const savedEnv = process.env.CONTROLLER_SESSION_ID;
  process.env.CONTROLLER_SESSION_ID = "sess-self-show";
  try {
    const parsed = cli.parseGoal(["show", "self"]);
    assert.equal(parsed.action, "show");
    assert.equal(parsed.sessionId, "sess-self-show");
  } finally {
    if (savedEnv === undefined) delete process.env.CONTROLLER_SESSION_ID;
    else process.env.CONTROLLER_SESSION_ID = savedEnv;
  }
});

// --- sessions monitor (issue #339) ---

test("parseMonitor start builds a monitor payload", async () => {
  const cli = await loadCli();
  const parsed = cli.parseMonitor([
    "start",
    "sess-abc",
    "--description",
    "watch CI",
    "--command",
    "gh pr checks 42 --watch",
    "--timeout-ms",
    "60000",
  ]);
  assert.equal(parsed.action, "start");
  assert.equal(parsed.sessionId, "sess-abc");
  assert.equal(parsed.body.description, "watch CI");
  assert.equal(parsed.body.command, "gh pr checks 42 --watch");
  assert.equal(parsed.body.timeoutMs, 60000);
  assert.equal(parsed.body.persistent, undefined);
});

test("parseMonitor start accepts --persistent", async () => {
  const cli = await loadCli();
  const parsed = cli.parseMonitor([
    "start",
    "sess-abc",
    "--description",
    "long-lived watcher",
    "--command",
    "tail -f /tmp/log",
    "--persistent",
  ]);
  assert.equal(parsed.body.persistent, true);
});

test("parseMonitor start rejects missing description", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = () => true;
  try {
    await assert.rejects(
      async () =>
        cli.parseMonitor([
          "start",
          "sess-abc",
          "--command",
          "watch ci",
        ]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
});

test("runMonitor start POSTs to the per-session monitors endpoint", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const calls = [];
  const stdoutChunks = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return {
      status: 201,
      json: async () => ({
        monitor: {
          id: "mon-1",
          sessionId: "sess-abc",
          description: "watch CI",
          command: "gh pr checks 42 --watch",
          lineCount: 0,
          persistent: false,
        },
      }),
    };
  };
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runMonitor(
      [
        "start",
        "sess-abc",
        "--description",
        "watch CI",
        "--command",
        "gh pr checks 42 --watch",
      ],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  const call = calls.find((c) =>
    c.url.endsWith("/api/sessions/sess-abc/monitors")
  );
  assert.ok(call, "expected a POST to the per-session monitors endpoint");
  assert.equal(call.init.method, "POST");
  const body = JSON.parse(call.init.body);
  assert.equal(body.description, "watch CI");
  assert.equal(body.command, "gh pr checks 42 --watch");
  const out = stdoutChunks.join("");
  assert.match(out, /Started monitor mon-1/);
  assert.match(out, /description="watch CI"/);
});

test("runMonitor list GETs the per-session monitors endpoint", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const calls = [];
  const stdoutChunks = [];
  globalThis.fetch = async (url) => {
    calls.push({ url: String(url) });
    return {
      status: 200,
      json: async () => ({
        monitors: [
          {
            id: "mon-1",
            sessionId: "sess-abc",
            description: "watch CI",
            command: "gh pr checks 42 --watch",
            lineCount: 3,
            persistent: false,
          },
        ],
      }),
    };
  };
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runMonitor(["list", "sess-abc"], "http://controller.test");
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  const call = calls.find((c) =>
    c.url.endsWith("/api/sessions/sess-abc/monitors")
  );
  assert.ok(call, "expected a GET to the per-session monitors endpoint");
  const out = stdoutChunks.join("");
  assert.match(out, /mon-1/);
  assert.match(out, /lines=3/);
});

test("runMonitor stop DELETEs the monitor endpoint", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const calls = [];
  const stdoutChunks = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    // `deleteJson` reads `.text()` for the body — match the real
    // Response shape so the helper doesn't crash on a mock.
    return {
      status: 200,
      json: async () => ({ ok: true }),
      text: async () => JSON.stringify({ ok: true }),
    };
  };
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runMonitor(["stop", "mon-1"], "http://controller.test");
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  const call = calls.find((c) =>
    c.url.endsWith("/api/sessions/monitors/mon-1")
  );
  assert.ok(call, "expected a DELETE to the monitor endpoint");
  assert.equal(call.init.method, "DELETE");
  const out = stdoutChunks.join("");
  assert.match(out, /Monitor stopped/);
});

test("parseMonitor start resolves 'self' via $CONTROLLER_SESSION_ID (issue #339, #375)", async () => {
  // The agent preamble teaches `monitor start <self> --description ...
  // --command ...` (issue #339); before #375 the parser forwarded the
  // literal "self" to the server. After the fix the value flows
  // through `resolveParentFlag`.
  const cli = await loadCli();
  const savedEnv = process.env.CONTROLLER_SESSION_ID;
  process.env.CONTROLLER_SESSION_ID = "sess-self-monitor";
  try {
    const parsed = cli.parseMonitor([
      "start",
      "self",
      "--description",
      "watch CI",
      "--command",
      "gh pr checks 42 --watch",
    ]);
    assert.equal(parsed.action, "start");
    assert.equal(parsed.sessionId, "sess-self-monitor");
    assert.equal(parsed.body.description, "watch CI");
    assert.equal(parsed.body.command, "gh pr checks 42 --watch");
  } finally {
    if (savedEnv === undefined) delete process.env.CONTROLLER_SESSION_ID;
    else process.env.CONTROLLER_SESSION_ID = savedEnv;
  }
});

test("parseMonitor start surfaces a clear error when 'self' has no env var (issue #375)", async () => {
  const cli = await loadCli();
  const savedEnv = process.env.CONTROLLER_SESSION_ID;
  delete process.env.CONTROLLER_SESSION_ID;
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () =>
        cli.parseMonitor([
          "start",
          "self",
          "--description",
          "watch CI",
          "--command",
          "gh pr checks 42 --watch",
        ]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
    if (savedEnv !== undefined) process.env.CONTROLLER_SESSION_ID = savedEnv;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /sessions monitor start/);
  assert.match(stderrText, /CONTROLLER_SESSION_ID/);
  assert.match(stderrText, /controller sessions list/);
});

test("parseMonitor list resolves 'self' via $CONTROLLER_SESSION_ID (issue #375)", async () => {
  // `monitor list <self>` is a natural operation for the agent ("which
  // monitors do I have running?"). Before #375 this forwarded the
  // literal "self" to the server.
  const cli = await loadCli();
  const savedEnv = process.env.CONTROLLER_SESSION_ID;
  process.env.CONTROLLER_SESSION_ID = "sess-self-mon-list";
  try {
    const parsed = cli.parseMonitor(["list", "self"]);
    assert.equal(parsed.action, "list");
    assert.equal(parsed.sessionId, "sess-self-mon-list");
  } finally {
    if (savedEnv === undefined) delete process.env.CONTROLLER_SESSION_ID;
    else process.env.CONTROLLER_SESSION_ID = savedEnv;
  }
});

test("parseMonitor stop does NOT resolve 'self' (issue #375)", async () => {
  // `stop` takes a monitor UUID, not a session id. The literal "self"
  // is forwarded verbatim — applying `resolveParentFlag` here would
  // turn a UUID-looking typo into a confusing env-var error.
  const cli = await loadCli();
  const parsed = cli.parseMonitor(["stop", "mon-self-uuid"]);
  assert.equal(parsed.action, "stop");
  assert.equal(parsed.monitorId, "mon-self-uuid");
});

// --- schedules surface (issue #243) ---

test("presetToCron maps structured presets to cron (mirror of server)", async () => {
  const cli = await loadCli();
  assert.equal(cli.presetToCron({ every: "minute" }), "* * * * *");
  assert.equal(cli.presetToCron({ every: "weekday", atHour: 9 }), "0 9 * * 1-5");
  assert.equal(cli.presetToCron({ every: "day", atHour: 8, atMinute: 15 }), "15 8 * * *");
  assert.equal(cli.presetToCron({ onDay: 1, atHour: 7 }), "0 7 * * 1");
  assert.equal(cli.presetToCron({}), null);
});

test("parseSchedules add builds a one-shot payload from --at", async () => {
  const cli = await loadCli();
  const parsed = cli.parseSchedules([
    "add",
    "demo",
    "--worktree",
    "wt-1",
    "--prompt",
    "Run the morning health check",
    "--at",
    "2026-06-26T08:00:00.000Z",
  ]);
  assert.equal(parsed.action, "add");
  assert.deepEqual(parsed.body, {
    worktreeId: "wt-1",
    prompt: "Run the morning health check",
    runAt: "2026-06-26T08:00:00.000Z",
    createdBy: "cli",
  });
});

test("parseSchedules add derives cron from --every/--on-day and forwards an explicit --cron", async () => {
  const cli = await loadCli();
  const derived = cli.parseSchedules([
    "add",
    "demo",
    "--worktree",
    "wt-1",
    "--prompt",
    "standup",
    "--every",
    "weekday",
    "--timezone",
    "America/New_York",
  ]);
  assert.equal(derived.body.cron, "0 9 * * 1-5");
  assert.equal(derived.body.timezone, "America/New_York");

  const explicit = cli.parseSchedules([
    "add",
    "demo",
    "--worktree",
    "wt-1",
    "--prompt",
    "standup",
    "--cron",
    "0 6 * * *",
  ]);
  assert.equal(explicit.body.cron, "0 6 * * *");
});

test("parseSchedules add requires a trigger (--at or --cron/--every)", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () =>
        cli.parseSchedules(["add", "demo", "--worktree", "wt-1", "--prompt", "x"]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /requires --at .* or --cron/);
});

test("parseSchedules add rejects an unknown flag (issue #306)", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () =>
        cli.parseSchedules([
          "add",
          "demo",
          "--worktree",
          "wt-1",
          "--prompt",
          "x",
          "--frobnicate",
          "yes",
        ]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /Unknown flag for schedules add/);
  assert.match(stderrText, /--frobnicate/);
  assert.match(stderrText, /--provider/);
  assert.match(stderrText, /--agent/);
});

test("parseSchedules add accepts --agent as an alias of --provider (issue #306)", async () => {
  const cli = await loadCli();
  const parsed = cli.parseSchedules([
    "add",
    "demo",
    "--worktree",
    "wt-1",
    "--prompt",
    "do the thing",
    "--at",
    "2026-06-26T08:00:00.000Z",
    "--agent",
    "claude",
  ]);
  assert.equal(parsed.body.provider, "claude");
});

test("parseSchedules add rejects --agent and --provider when they disagree (issue #306)", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () =>
        cli.parseSchedules([
          "add",
          "demo",
          "--worktree",
          "wt-1",
          "--prompt",
          "x",
          "--at",
          "2026-06-26T08:00:00.000Z",
          "--agent",
          "claude",
          "--provider",
          "codex",
        ]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /disagree/);
});

test("parseSchedules list defaults to including disabled", async () => {
  const cli = await loadCli();
  assert.equal(cli.parseSchedules(["list", "demo"]).includeDisabled, true);
  assert.equal(cli.parseSchedules(["list", "demo", "--enabled-only"]).includeDisabled, false);
});

test("runSchedules add resolves the project and POSTs to the schedules endpoint", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const calls = [];
  const stdoutChunks = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/api/projects")) {
      return { status: 200, json: async () => [{ id: "proj-uuid-1", name: "demo" }] };
    }
    if (String(url).endsWith("/api/projects/proj-uuid-1/schedules")) {
      return {
        status: 201,
        json: async () => ({ id: "sched-1", nextRunAt: "2026-06-26T08:00:00.000Z" }),
      };
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  };
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runSchedules(
      ["add", "demo", "--worktree", "wt-1", "--prompt", "hi", "--at", "2026-06-26T08:00:00.000Z"],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  const postCall = calls.find(
    (c) => c.url === "http://controller.test/api/projects/proj-uuid-1/schedules" && c.init?.method === "POST"
  );
  assert.ok(postCall, "expected a POST to the schedules endpoint");
  const body = JSON.parse(postCall.init.body);
  assert.equal(body.worktreeId, "wt-1");
  assert.equal(body.runAt, "2026-06-26T08:00:00.000Z");
  assert.match(stdoutChunks.join(""), /Created schedule sched-1/);
});

// ---------------------------------------------------------------------------
// integrations create + list --all (issue #279)
// ---------------------------------------------------------------------------

test("parseIntegrations create builds a single-scheme registry payload with a Bearer header attachment", async () => {
  const cli = await loadCli();
  const parsed = cli.parseIntegrations([
    "create",
    "--name",
    "NotionCustom",
    "--transport-mode",
    "rest",
    "--transport-config",
    "baseUrl=https://api.notion.com/v1",
    "--transport-header",
    "Notion-Version=2026-03-11",
    "--scheme-acquisition",
    "static",
    "--scheme-attachment",
    "header:Authorization",
    "--scheme-attachment-prefix",
    "Bearer ",
    "--scheme-secret",
    "secret_xyz",
  ]);
  assert.equal(parsed.action, "create");
  assert.equal(parsed.body.name, "NotionCustom");
  assert.equal(parsed.body.transport.mode, "rest");
  assert.deepEqual(parsed.body.transport.config, { baseUrl: "https://api.notion.com/v1" });
  assert.deepEqual(parsed.body.transport.headers, { "Notion-Version": "2026-03-11" });
  assert.deepEqual(parsed.body.auth.schemes, [
    {
      acquisition: "static",
      attachment: { kind: "header", name: "Authorization", prefix: "Bearer " },
      secret: "secret_xyz",
    },
  ]);
  // `--enabled` is omitted so the server default (true) applies.
  assert.equal("enabled" in parsed.body, false);
});

test("parseIntegrations create supports a multi-scheme AND-set (Trello shape) and forwards --enabled", async () => {
  const cli = await loadCli();
  const parsed = cli.parseIntegrations([
    "create",
    "--name",
    "Trello",
    "--enabled",
    "false",
    "--transport-mode",
    "rest",
    "--transport-config",
    "baseUrl=https://api.trello.com/1",
    "--scheme-acquisition",
    "static",
    "--scheme-attachment",
    "query:key",
    "--scheme-secret",
    "APIKEY",
    "--scheme-acquisition",
    "static",
    "--scheme-attachment",
    "query:token",
    "--scheme-secret",
    "USERTOKEN",
  ]);
  assert.equal(parsed.action, "create");
  assert.equal(parsed.body.enabled, false);
  assert.equal(parsed.body.auth.schemes.length, 2);
  assert.deepEqual(parsed.body.auth.schemes[0], {
    acquisition: "static",
    attachment: { kind: "query", name: "key" },
    secret: "APIKEY",
  });
  assert.deepEqual(parsed.body.auth.schemes[1], {
    acquisition: "static",
    attachment: { kind: "query", name: "token" },
    secret: "USERTOKEN",
  });
});

test("parseIntegrations create rejects invalid transport modes and acquisitions with a clear error", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () =>
        cli.parseIntegrations([
          "create",
          "--name",
          "x",
          "--transport-mode",
          "websocket",
          "--scheme-acquisition",
          "static",
        ]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /--transport-mode must be one of/);
  assert.match(stderrText, /websocket/);

  // Reset and test the acquisition validator.
  stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () =>
        cli.parseIntegrations([
          "create",
          "--name",
          "x",
          "--transport-mode",
          "rest",
          "--scheme-acquisition",
          "magic",
        ]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /--scheme-acquisition must be one of/);
  assert.match(stderrText, /magic/);
});

test("parseIntegrations create rejects attachments for hmac/mtls/cloud and malformed attachment forms", async () => {
  const cli = await loadCli();
  for (const bad of [
    "--scheme-attachment", "header:Authorization",
    "--scheme-acquisition", "hmac",
  ]) void bad;
  const cases = [
    {
      // hmac is non-attachable.
      argv: [
        "create",
        "--name", "x", "--transport-mode", "rest",
        "--scheme-acquisition", "hmac",
        "--scheme-attachment", "header:Authorization",
      ],
      matches: /--scheme-attachment is not valid for acquisition "hmac"/,
    },
    {
      // missing colon
      argv: [
        "create", "--name", "x", "--transport-mode", "rest",
        "--scheme-acquisition", "static",
        "--scheme-attachment", "header",
      ],
      matches: /--scheme-attachment must be in the form <header\|query>:<name>/,
    },
    {
      // wrong kind
      argv: [
        "create", "--name", "x", "--transport-mode", "rest",
        "--scheme-acquisition", "static",
        "--scheme-attachment", "cookie:session",
      ],
      matches: /--scheme-attachment kind must be "header" or "query"/,
    },
  ];
  for (const { argv, matches } of cases) {
    const originalExit = process.exit;
    const originalStderr = process.stderr.write.bind(process.stderr);
    let exitCode = null;
    let stderrText = "";
    process.exit = (code) => {
      exitCode = code;
      throw new Error("__exit__");
    };
    process.stderr.write = (chunk) => {
      stderrText += String(chunk);
      return true;
    };
    try {
      await assert.rejects(
        async () => cli.parseIntegrations(argv),
        /__exit__/
      );
    } finally {
      process.exit = originalExit;
      process.stderr.write = originalStderr;
    }
    assert.equal(exitCode, 1, `expected ${JSON.stringify(argv)} to fail`);
    assert.match(stderrText, matches, `stderr did not match for ${JSON.stringify(argv)}: ${stderrText}`);
  }
});

test("parseIntegrations create marks --scheme-secret-file and stdin sources for async resolution", async () => {
  const cli = await loadCli();
  const parsed = cli.parseIntegrations([
    "create",
    "--name",
    "x",
    "--transport-mode",
    "rest",
    "--scheme-acquisition",
    "static",
    "--scheme-attachment",
    "header:Authorization",
    "--scheme-secret-file",
    "/tmp/secret.txt",
  ]);
  // The parser leaves a sentinel so the async run path can read the file
  // and patch the secret onto the body before the POST. The sentinel must
  // never reach the wire.
  assert.equal(parsed.body.auth.schemes[0].secret, "");
  assert.deepEqual(parsed.body.auth.schemes[0].__secretSource, {
    kind: "file",
    path: "/tmp/secret.txt",
  });

  const stdinParsed = cli.parseIntegrations([
    "create",
    "--name",
    "x",
    "--transport-mode",
    "rest",
    "--scheme-acquisition",
    "static",
    "--scheme-attachment",
    "header:Authorization",
    "--scheme-secret",
    "-",
  ]);
  assert.equal(stdinParsed.body.auth.schemes[0].secret, "");
  assert.deepEqual(stdinParsed.body.auth.schemes[0].__secretSource, { kind: "stdin" });

  // The shell hands us `--scheme-secret=-` as a single argv token. The
  // documented `echo "$TOKEN" | controller integrations create ...` idiom
  // (PR review from Codex on #281) only works if the parser accepts the
  // `=` form, not just the separate-token form.
  const stdinEquals = cli.parseIntegrations([
    "create",
    "--name", "x",
    "--transport-mode", "rest",
    "--scheme-acquisition=static",
    "--scheme-attachment=header:Authorization",
    "--scheme-secret=-",
  ]);
  assert.equal(stdinEquals.body.auth.schemes[0].secret, "");
  assert.deepEqual(stdinEquals.body.auth.schemes[0].__secretSource, { kind: "stdin" });
});

test("parseIntegrations create accepts --flag=value shorthand for all value flags", async () => {
  const cli = await loadCli();
  const parsed = cli.parseIntegrations([
    "create",
    "--name=myapi",
    "--enabled=false",
    "--transport-mode=rest",
    "--transport-config=baseUrl=https://api.example.com/v1",
    "--transport-header=Accept=application/json",
    "--scheme-acquisition=static",
    "--scheme-id=scheme-1",
    "--scheme-attachment=header:Authorization",
    "--scheme-attachment-prefix=Bearer ",
    "--scheme-config=clientId=abc",
    "--scheme-config=scope=read:all",
    "--scheme-secret=INLINE",
  ]);
  assert.equal(parsed.body.name, "myapi");
  assert.equal(parsed.body.enabled, false);
  assert.equal(parsed.body.transport.mode, "rest");
  assert.deepEqual(parsed.body.transport.config, { baseUrl: "https://api.example.com/v1" });
  assert.deepEqual(parsed.body.transport.headers, { Accept: "application/json" });
  const scheme = parsed.body.auth.schemes[0];
  assert.equal(scheme.id, "scheme-1");
  assert.equal(scheme.acquisition, "static");
  assert.deepEqual(scheme.attachment, { kind: "header", name: "Authorization", prefix: "Bearer " });
  assert.deepEqual(scheme.config, { clientId: "abc", scope: "read:all" });
  assert.equal(scheme.secret, "INLINE");
});

test("parseIntegrations create rejects --scheme-secret and --scheme-secret-file on the same block", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () =>
        cli.parseIntegrations([
          "create", "--name", "x", "--transport-mode", "rest",
          "--scheme-acquisition", "static",
          "--scheme-attachment", "header:Authorization",
          "--scheme-secret", "inline",
          "--scheme-secret-file", "/tmp/secret.txt",
        ]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /--scheme-secret and --scheme-secret-file are mutually exclusive/);
});

test("parseIntegrations list --all routes to the registry view, not the gateway", async () => {
  const cli = await loadCli();
  assert.deepEqual(cli.parseIntegrations(["list", "--all"]), {
    action: "registry-list",
    body: { json: false },
  });
  assert.deepEqual(cli.parseIntegrations(["list", "--all", "--json"]), {
    action: "registry-list",
    body: { json: true },
  });
});

test("runIntegrations create POSTs to /api/integrations/, strips secret sentinels, and prints id+name", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const calls = [];
  const stdoutChunks = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return {
      status: 201,
      json: async () => ({
        id: "conn-abc",
        name: "Trello",
        enabled: true,
        transport: { mode: "rest" },
        auth: { schemes: [] },
      }),
    };
  };
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runIntegrations(
      [
        "create",
        "--name", "Trello",
        "--transport-mode", "rest",
        "--scheme-acquisition", "static",
        "--scheme-attachment", "query:key",
        "--scheme-secret", "K",
      ],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  assert.equal(calls.length, 1);
  // The registry route is `/api/integrations/`, not the gateway prefix.
  assert.equal(calls[0].url, "http://controller.test/api/integrations/");
  assert.equal(calls[0].init.method, "POST");
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.cwd, process.cwd());
  assert.equal(body.name, "Trello");
  // Sentinel must not reach the wire.
  assert.equal("__secretSource" in body.auth.schemes[0], false);
  assert.equal(body.auth.schemes[0].secret, "K");
  assert.match(stdoutChunks.join(""), /Created integration Trello \(id=conn-abc\) \[mode=rest\]/);
});

test("runIntegrations create reads --scheme-secret-file and never includes the sentinel on the wire", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ctrl-cli-"));
  const secretPath = path.join(dir, "secret.txt");
  await fs.writeFile(secretPath, "TOP-SECRET\n", "utf-8");

  const calls = [];
  const stdoutChunks = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return {
      status: 201,
      json: async () => ({
        id: "conn-1",
        name: "x",
        enabled: true,
        transport: { mode: "rest" },
        auth: { schemes: [] },
      }),
    };
  };
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runIntegrations(
      [
        "create",
        "--name", "x",
        "--transport-mode", "rest",
        "--scheme-acquisition", "static",
        "--scheme-attachment", "header:Authorization",
        "--scheme-secret-file", secretPath,
      ],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
    await fs.rm(dir, { recursive: true, force: true });
  }
  const body = JSON.parse(calls[0].init.body);
  // Trailing newline stripped; sentinel stripped.
  assert.equal(body.auth.schemes[0].secret, "TOP-SECRET");
  assert.equal("__secretSource" in body.auth.schemes[0], false);
  // The file contents must never reach stdout/stderr via the CLI's writes.
  for (const chunk of stdoutChunks) {
    assert.ok(!chunk.includes("TOP-SECRET"), `secret leaked to stdout: ${chunk}`);
  }
});

test("runIntegrations create with --scheme-secret=- reads from stdin and never echoes the value", async () => {
  // Regression test for the PR review from Codex on #281: the
  // documented `echo "$TOKEN" | controller integrations create ...` form
  // only works if `--scheme-secret=-` is accepted as a single argv token
  // and the secret is read from stdin at submit time.
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);

  // Feed stdin a known value. `process.stdin` is a TTY in the test
  // runner, so we patch the readable factory with a one-shot stream.
  const { Readable } = await import("node:stream");
  const originalStdin = process.stdin;
  const fakeStdin = Readable.from(["FROM-STDIN\n"]);
  Object.defineProperty(process, "stdin", { value: fakeStdin, configurable: true });

  const calls = [];
  const stdoutChunks = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return {
      status: 201,
      json: async () => ({
        id: "conn-1",
        name: "x",
        enabled: true,
        transport: { mode: "rest" },
        auth: { schemes: [] },
      }),
    };
  };
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runIntegrations(
      [
        "create",
        "--name", "x",
        "--transport-mode", "rest",
        "--scheme-acquisition", "static",
        "--scheme-attachment", "header:Authorization",
        "--scheme-secret=-",
      ],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
    Object.defineProperty(process, "stdin", { value: originalStdin, configurable: true });
  }
  assert.equal(calls.length, 1);
  const body = JSON.parse(calls[0].init.body);
  // Trailing newline stripped; sentinel stripped.
  assert.equal(body.auth.schemes[0].secret, "FROM-STDIN");
  assert.equal("__secretSource" in body.auth.schemes[0], false);
  for (const chunk of stdoutChunks) {
    assert.ok(!chunk.includes("FROM-STDIN"), `secret leaked to stdout: ${chunk}`);
  }
});

test("runIntegrations list --all GETs the registry endpoint and prints full records", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const calls = [];
  const stdoutChunks = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return {
      status: 200,
      json: async () => ([
        {
          id: "conn-1",
          name: "Notion",
          enabled: true,
          transport: { mode: "rest" },
          auth: { schemes: [{ id: "s1", acquisition: "static", hasSecret: true, config: {}, attachment: { kind: "header", name: "Authorization" } }] },
        },
        {
          id: "conn-2",
          name: "Disabled",
          enabled: false,
          transport: { mode: "cli" },
          auth: { schemes: [] },
        },
      ]),
    };
  };
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runIntegrations(["list", "--all"], "http://controller.test");
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://controller.test/api/integrations/");
  // GET, not POST (the registry index is read-only).
  assert.equal(calls[0].init, undefined);
  const out = stdoutChunks.join("");
  assert.match(out, /conn-1  Notion  \[enabled\]  rest/);
  assert.match(out, /conn-2  Disabled  \[disabled\]  cli/);
  // Secret values must not appear (and the server never returns them anyway).
  assert.ok(!out.includes("secret"));
});

// ---------------------------------------------------------------------------
// `controller browser` parser (issue #323)
// ---------------------------------------------------------------------------

test("parseBrowser builds an open command without --insecure by default", async () => {
  const cli = await loadCli();
  assert.deepEqual(
    cli.parseBrowser(["open", "https://localhost:5050"]),
    { action: "open", params: { url: "https://localhost:5050", insecure: false } }
  );
});

test("parseBrowser extracts --insecure on open", async () => {
  const cli = await loadCli();
  assert.deepEqual(
    cli.parseBrowser(["open", "--insecure", "https://localhost:5050"]),
    { action: "open", params: { url: "https://localhost:5050", insecure: true } }
  );
});

test("parseBrowser accepts --insecure after the URL", async () => {
  const cli = await loadCli();
  assert.deepEqual(
    cli.parseBrowser(["open", "https://localhost:5050", "--insecure"]),
    { action: "open", params: { url: "https://localhost:5050", insecure: true } }
  );
});

test("parseBrowser snapshot / click / type still work", async () => {
  const cli = await loadCli();
  assert.deepEqual(
    cli.parseBrowser(["snapshot", "--a11y", "text=Cancel"]),
    { action: "snapshot", params: { selector: "text=Cancel", a11y: true } }
  );
  assert.deepEqual(
    cli.parseBrowser(["click", "ref=e3"]),
    { action: "click", params: { selector: "ref=e3" } }
  );
  assert.deepEqual(
    cli.parseBrowser(["type", "input[name=q]", "hello", "--submit"]),
    { action: "type", params: { selector: "input[name=q]", text: "hello", submit: true } }
  );
});

test("parseBrowser evidence commands validate bounded inputs", async () => {
  const cli = await loadCli();
  assert.deepEqual(cli.parseBrowser(["screenshot", "--full-page"]), { action: "screenshot", params: { fullPage: true } });
  assert.deepEqual(cli.parseBrowser(["viewport", "mobile"]), { action: "viewport", params: { preset: "mobile" } });
  assert.deepEqual(cli.parseBrowser(["viewport", "default"]), { action: "viewport", params: { preset: "default" } });
  assert.deepEqual(cli.parseBrowser(["diagnostics", "--limit", "5"]), { action: "diagnostics", params: { limit: 5 } });
});

// `controller browser set-files` parser (issue #356).
test("parseBrowser supports bounded waits and interaction primitives", async () => {
  const cli = await loadCli();
  assert.deepEqual(cli.parseBrowser(["wait", "visible", "#ready", "--timeout-ms", "1200"]), {
    action: "wait", params: { condition: "visible", value: "#ready", timeoutMs: 1200 },
  });
  assert.deepEqual(cli.parseBrowser(["scroll", "0", "600"]), { action: "scroll", params: { x: 0, y: 600 } });
  assert.deepEqual(cli.parseBrowser(["keys", "Escape"]), { action: "keys", params: { key: "Escape" } });
  assert.deepEqual(cli.parseBrowser(["back"]), { action: "back", params: {} });
});

// ---------------------------------------------------------------------------

test("parseBrowser set-files builds the canonical payload from a single path", async () => {
  const cli = await loadCli();
  assert.deepEqual(
    cli.parseBrowser(["set-files", "ref=e3", "/worktree/dist/file.png"]),
    {
      action: "setFiles",
      params: {
        selector: "ref=e3",
        paths: ["/worktree/dist/file.png"],
        allowOutside: false,
      },
    }
  );
});

test("parseBrowser set-files threads --path through for additional files", async () => {
  const cli = await loadCli();
  assert.deepEqual(
    cli.parseBrowser([
      "set-files",
      "input[type=file][multiple]",
      "/worktree/a.pdf",
      "--path",
      "/worktree/b.pdf",
      "--path",
      "/worktree/c.pdf",
    ]),
    {
      action: "setFiles",
      params: {
        selector: "input[type=file][multiple]",
        paths: ["/worktree/a.pdf", "/worktree/b.pdf", "/worktree/c.pdf"],
        allowOutside: false,
      },
    }
  );
});

test("parseBrowser set-files forwards --allow-outside", async () => {
  const cli = await loadCli();
  assert.deepEqual(
    cli.parseBrowser([
      "set-files",
      "ref=e3",
      "/tmp/external.pdf",
      "--allow-outside",
    ]),
    {
      action: "setFiles",
      params: {
        selector: "ref=e3",
        paths: ["/tmp/external.pdf"],
        allowOutside: true,
      },
    }
  );
});

test("parseBrowser set-files rejects a missing selector", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () => cli.parseBrowser(["set-files"]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /requires a <selector>/);
});

test("parseBrowser set-files rejects a missing initial path", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () => cli.parseBrowser(["set-files", "ref=e3"]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /requires a <path>/);
});

test("parseBrowser set-files rejects --path with no value", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () => cli.parseBrowser(["set-files", "ref=e3", "/a", "--path"]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /--path requires a value/);
});

test("parseBrowser set-files rejects unknown flags", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () => cli.parseBrowser(["set-files", "ref=e3", "/a", "--bogus"]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /Unknown flag for browser set-files/);
  assert.match(stderrText, /--bogus/);
});

// --- sessions list (issue #353) ---

test("parseSessions list builds a list payload from the new flags", async () => {
  const cli = await loadCli();
  const parsed = cli.parseSessions([
    "list",
    "demo",
    "--worktree",
    "wt-1",
    "--parent",
    "sess-parent",
    "--provider",
    "codex",
    "--json",
    "--limit",
    "25",
  ]);
  assert.equal(parsed.project, "demo");
  assert.equal(parsed.action, "list");
  assert.deepEqual(parsed.body, {
    worktreeId: "wt-1",
    parentId: "sess-parent",
    provider: "codex",
    json: true,
    limit: 25,
  });
});

test("parseSessions list accepts a missing <project> (resolved from cwd)", async () => {
  const cli = await loadCli();
  const parsed = cli.parseSessions(["list"]);
  assert.equal(parsed.project, "");
  assert.equal(parsed.action, "list");
  // No flags supplied → body should be the empty shape so the dispatcher
  // can spread it without surprises.
  assert.deepEqual(parsed.body, {});
});

test("parseSessions list rejects an unknown flag with a clear error (issue #306)", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () => cli.parseSessions(["list", "--online"]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /Unknown flag for sessions list/);
  assert.match(stderrText, /--online/);
  // The error must list the valid flags so the caller can fix the typo
  // without reading the source.
  assert.match(stderrText, /--worktree/);
  assert.match(stderrText, /--parent/);
  assert.match(stderrText, /--json/);
});

test("parseSessions list rejects a non-positive --limit with a clear error", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () => cli.parseSessions(["list", "--limit", "0"]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /--limit must be a positive integer/);
});

test("parseSessions start --parent self resolves via $CONTROLLER_SESSION_ID (issue #353, #355)", async () => {
  const cli = await loadCli();
  const savedEnv = process.env.CONTROLLER_SESSION_ID;
  process.env.CONTROLLER_SESSION_ID = "sess-self-42";
  try {
    const parsed = cli.parseSessions([
      "start",
      "--worktree",
      "wt-1",
      "--parent",
      "self",
      "spawn a child",
    ]);
    assert.equal(parsed.action, "start");
    assert.equal(parsed.body.parentId, "sess-self-42");
  } finally {
    if (savedEnv === undefined) delete process.env.CONTROLLER_SESSION_ID;
    else process.env.CONTROLLER_SESSION_ID = savedEnv;
  }
});

test("parseSessions start --parent self surfaces a clear error when CONTROLLER_SESSION_ID is unset (issue #353, #355)", async () => {
  const cli = await loadCli();
  const savedEnv = process.env.CONTROLLER_SESSION_ID;
  delete process.env.CONTROLLER_SESSION_ID;
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () =>
        cli.parseSessions([
          "start",
          "--worktree",
          "wt-1",
          "--parent",
          "self",
          "spawn a child",
        ]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
    if (savedEnv !== undefined) process.env.CONTROLLER_SESSION_ID = savedEnv;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /CONTROLLER_SESSION_ID/);
  assert.match(stderrText, /controller sessions list/);
});

test("parseSessions list --parent self resolves via $CONTROLLER_SESSION_ID (issue #353)", async () => {
  const cli = await loadCli();
  const savedEnv = process.env.CONTROLLER_SESSION_ID;
  process.env.CONTROLLER_SESSION_ID = "sess-self-99";
  try {
    const parsed = cli.parseSessions(["list", "--parent", "self"]);
    assert.equal(parsed.action, "list");
    assert.equal(parsed.body.parentId, "sess-self-99");
  } finally {
    if (savedEnv === undefined) delete process.env.CONTROLLER_SESSION_ID;
    else process.env.CONTROLLER_SESSION_ID = savedEnv;
  }
});

test("parseSessions start passes an explicit --parent through unchanged (issue #355)", async () => {
  // The `self` alias is the only string substitution on `--parent`;
  // any other value is forwarded verbatim so the server can use it
  // directly. This guards against a future refactor that tries to
  // resolve the value client-side (e.g. via `locateSessionById`).
  const cli = await loadCli();
  const parsed = cli.parseSessions([
    "start",
    "--worktree",
    "wt-1",
    "--parent",
    "sess-explicit",
    "hi",
  ]);
  assert.equal(parsed.body.parentId, "sess-explicit");
  assert.equal(Object.prototype.hasOwnProperty.call(parsed.body, "provider"), false);
});

test("parseSessions start without --parent omits the body field (issue #355)", async () => {
  // The start POST endpoint distinguishes "no parent" (absent key) from
  // "parent is empty string" — make sure the CLI doesn't accidentally
  // send a parentId: "" when the flag is missing.
  const cli = await loadCli();
  const parsed = cli.parseSessions([
    "start",
    "--worktree",
    "wt-1",
    "hi",
  ]);
  assert.equal(
    Object.prototype.hasOwnProperty.call(parsed.body, "parentId"),
    false,
    "parentId should be absent when --parent is not provided"
  );
});

test("runSessions list GETs the per-worktree session list and prints one row per match (issue #353)", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const calls = [];
  const stdoutChunks = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).endsWith("/api/projects")) {
      return {
        status: 200,
        json: async () => [{ id: "proj-uuid-1", name: "controller" }],
      };
    }
    if (
      String(url).endsWith(
        "/api/projects/proj-uuid-1/sessions?worktreeId=wt-1"
      )
    ) {
      return {
        status: 200,
        json: async () => [
          {
            id: "sess-a",
            title: "Triage issue 190",
            provider: "codex",
            worktreeId: "wt-1",
            parentId: "sess-parent",
            lastActiveAt: "2026-09-13T10:00:00.000Z",
          },
          {
            id: "sess-b",
            title: "Review PR #42",
            provider: "claude",
            worktreeId: "wt-1",
            lastActiveAt: "2026-09-12T09:00:00.000Z",
          },
        ],
      };
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  };
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runSessions(
      ["list", "controller", "--worktree", "wt-1"],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  // The per-worktree list endpoint is hit directly because --worktree
  // is supplied (no need to walk every worktree).
  assert.ok(
    calls.some((c) =>
      c.endsWith("/api/projects/proj-uuid-1/sessions?worktreeId=wt-1")
    ),
    "expected a GET to the per-worktree sessions endpoint"
  );
  const out = stdoutChunks.join("");
  // Both rows print, one per line.
  assert.match(out, /sess-a\s+\[codex\]\s+Triage issue 190/);
  assert.match(out, /sess-b\s+\[claude\]\s+Review PR #42/);
  // The parent link is surfaced so a coordinator can see children at a glance.
  assert.match(out, /parent=sess-parent/);
});

test("runSessions list applies the --parent filter client-side (issue #353)", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const calls = [];
  const stdoutChunks = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).endsWith("/api/projects")) {
      return {
        status: 200,
        json: async () => [{ id: "proj-uuid-1", name: "controller" }],
      };
    }
    if (String(url).endsWith("/api/projects/proj-uuid-1/worktrees")) {
      return {
        status: 200,
        json: async () => [
          { id: "wt-1", name: "main", isMain: true },
          { id: "wt-2", name: "feature", isMain: false },
        ],
      };
    }
    if (String(url).includes("/api/projects/proj-uuid-1/sessions?worktreeId=")) {
      const worktreeId = new URL(url).searchParams.get("worktreeId");
      // The parent lives on the main worktree, the child on the feature
      // worktree — exactly the cross-worktree case #351's fix addressed.
      // The CLI must walk both and pick out the child by `parentId`.
      if (worktreeId === "wt-1") {
        return {
          status: 200,
          json: async () => [
            {
              id: "sess-parent",
              title: "Coordinator",
              provider: "codex",
              worktreeId: "wt-1",
              lastActiveAt: "2026-09-13T09:00:00.000Z",
            },
            {
              id: "sess-other-on-main",
              title: "Unrelated",
              provider: "claude",
              worktreeId: "wt-1",
              lastActiveAt: "2026-09-13T08:00:00.000Z",
            },
          ],
        };
      }
      if (worktreeId === "wt-2") {
        return {
          status: 200,
          json: async () => [
            {
              id: "sess-child",
              title: "Fix the bug",
              provider: "claude",
              worktreeId: "wt-2",
              parentId: "sess-parent",
              lastActiveAt: "2026-09-13T10:00:00.000Z",
            },
            {
              id: "sess-other-on-feature",
              title: "Another",
              provider: "codex",
              worktreeId: "wt-2",
              lastActiveAt: "2026-09-12T10:00:00.000Z",
            },
          ],
        };
      }
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  };
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runSessions(
      ["list", "controller", "--parent", "sess-parent"],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  // Both worktrees are walked; the CLI does not assume a single
  // per-project session store.
  assert.ok(
    calls.some((c) => c.endsWith("/api/projects/proj-uuid-1/worktrees")),
    "expected a GET to the worktrees endpoint to enumerate them"
  );
  assert.ok(
    calls.some((c) =>
      c.endsWith("/api/projects/proj-uuid-1/sessions?worktreeId=wt-1")
    ),
    "expected a walk of the main worktree's sessions"
  );
  assert.ok(
    calls.some((c) =>
      c.endsWith("/api/projects/proj-uuid-1/sessions?worktreeId=wt-2")
    ),
    "expected a walk of the feature worktree's sessions"
  );
  const out = stdoutChunks.join("");
  // Only the child matches; the parent, the other-on-main, and the
  // other-on-feature are filtered out client-side. The child row
  // legitimately contains the parent's id in `parent=<id>` so we
  // assert on the formatted provider tags and titles, not the parent
  // id text appearing anywhere in the output.
  assert.match(out, /sess-child/);
  assert.match(out, /Fix the bug/);
  // The other sessions' titles should not appear (Coordinator = the
  // parent's title; Unrelated / Another = the other two siblings).
  assert.doesNotMatch(out, /Coordinator/);
  assert.doesNotMatch(out, /Unrelated/);
  assert.doesNotMatch(out, /Another/);
  // The parent's own id appears as a column value for the child, so
  // check that it does not appear in the row-leading id slot.
  assert.doesNotMatch(out, /^sess-parent /m);
  assert.doesNotMatch(out, /^sess-other-on-main /m);
  assert.doesNotMatch(out, /^sess-other-on-feature /m);
});

test("runSessions list applies the --provider filter client-side (issue #353)", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/api/projects")) {
      return {
        status: 200,
        json: async () => [{ id: "proj-uuid-1", name: "controller" }],
      };
    }
    if (String(url).endsWith("/api/projects/proj-uuid-1/worktrees")) {
      return {
        status: 200,
        json: async () => [{ id: "wt-1", name: "main", isMain: true }],
      };
    }
    if (String(url).includes("/api/projects/proj-uuid-1/sessions?worktreeId=")) {
      return {
        status: 200,
        json: async () => [
          {
            id: "sess-codex",
            title: "Codex session",
            provider: "codex",
            worktreeId: "wt-1",
            lastActiveAt: "2026-09-13T10:00:00.000Z",
          },
          {
            id: "sess-claude",
            title: "Claude session",
            provider: "claude",
            worktreeId: "wt-1",
            lastActiveAt: "2026-09-12T10:00:00.000Z",
          },
        ],
      };
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  };
  const stdoutChunks = [];
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runSessions(
      ["list", "controller", "--provider", "codex"],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  const out = stdoutChunks.join("");
  assert.match(out, /sess-codex/);
  assert.doesNotMatch(out, /sess-claude/);
});

test("runSessions list --json emits NDJSON (issue #353)", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/api/projects")) {
      return {
        status: 200,
        json: async () => [{ id: "proj-uuid-1", name: "controller" }],
      };
    }
    if (String(url).endsWith("/api/projects/proj-uuid-1/worktrees")) {
      return {
        status: 200,
        json: async () => [{ id: "wt-1", name: "main", isMain: true }],
      };
    }
    if (String(url).includes("/api/projects/proj-uuid-1/sessions?worktreeId=")) {
      return {
        status: 200,
        json: async () => [
          {
            id: "sess-a",
            title: "First",
            provider: "codex",
            worktreeId: "wt-1",
            lastActiveAt: "2026-09-13T10:00:00.000Z",
          },
          {
            id: "sess-b",
            title: "Second",
            provider: "claude",
            worktreeId: "wt-1",
            lastActiveAt: "2026-09-12T10:00:00.000Z",
          },
        ],
      };
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  };
  const stdoutChunks = [];
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runSessions(
      ["list", "controller", "--json"],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  const lines = stdoutChunks.join("").split("\n").filter(Boolean);
  assert.equal(lines.length, 2);
  const first = JSON.parse(lines[0]);
  const second = JSON.parse(lines[1]);
  assert.equal(first.id, "sess-a");
  assert.equal(first.title, "First");
  assert.equal(second.id, "sess-b");
  assert.equal(second.title, "Second");
});

test("runSessions list prints 'No sessions match.' for an empty filter result (issue #353)", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/api/projects")) {
      return {
        status: 200,
        json: async () => [{ id: "proj-uuid-1", name: "controller" }],
      };
    }
    if (String(url).endsWith("/api/projects/proj-uuid-1/worktrees")) {
      return {
        status: 200,
        json: async () => [{ id: "wt-1", name: "main", isMain: true }],
      };
    }
    if (String(url).includes("/api/projects/proj-uuid-1/sessions?worktreeId=")) {
      return { status: 200, json: async () => [] };
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  };
  const stdoutChunks = [];
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runSessions(
      ["list", "controller", "--parent", "no-children-here"],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  assert.equal(stdoutChunks.join(""), "No sessions match.\n");
});

test("runSessions list --json emits nothing on an empty filter result (PR #354 review)", async () => {
  // The PR #354 review pointed out that the human-only `No sessions
  // match.` copy broke NDJSON pipelines on a legitimate zero-result
  // query — `jq` could not parse a string literal where it expected a
  // JSON object. `--json` mode must emit zero records (no stdout
  // writes at all) so consumers can iterate / count rows without
  // special-casing the empty case. Exit code is still 0 so a
  // zero-result query is not an error.
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const originalExit = process.exit;
  let exitCode = null;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/api/projects")) {
      return {
        status: 200,
        json: async () => [{ id: "proj-uuid-1", name: "controller" }],
      };
    }
    if (String(url).endsWith("/api/projects/proj-uuid-1/worktrees")) {
      return {
        status: 200,
        json: async () => [{ id: "wt-1", name: "main", isMain: true }],
      };
    }
    if (String(url).includes("/api/projects/proj-uuid-1/sessions?worktreeId=")) {
      return { status: 200, json: async () => [] };
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  };
  const stdoutChunks = [];
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  process.exit = (code) => {
    exitCode = code;
  };
  try {
    await cli.runSessions(
      ["list", "controller", "--parent", "no-children-here", "--json"],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
    process.exit = originalExit;
  }
  // Empty output, no human-only copy mixed in. NDJSON consumers
  // (jq, wc -l, xargs) treat this as "zero rows" naturally.
  assert.equal(
    stdoutChunks.join(""),
    "",
    "an empty --json filter result must produce no stdout writes"
  );
  assert.notEqual(exitCode, 1, "an empty result is not an error");
});

test("runSessions list enforces --limit by truncating the result set (issue #353)", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/api/projects")) {
      return {
        status: 200,
        json: async () => [{ id: "proj-uuid-1", name: "controller" }],
      };
    }
    if (String(url).endsWith("/api/projects/proj-uuid-1/worktrees")) {
      return {
        status: 200,
        json: async () => [{ id: "wt-1", name: "main", isMain: true }],
      };
    }
    if (String(url).includes("/api/projects/proj-uuid-1/sessions?worktreeId=")) {
      // Five rows; --limit 2 should keep the two most-recent.
      return {
        status: 200,
        json: async () => [
          { id: "sess-1", title: "1", provider: "codex", worktreeId: "wt-1", lastActiveAt: "2026-09-13T10:00:00.000Z" },
          { id: "sess-2", title: "2", provider: "codex", worktreeId: "wt-1", lastActiveAt: "2026-09-12T10:00:00.000Z" },
          { id: "sess-3", title: "3", provider: "codex", worktreeId: "wt-1", lastActiveAt: "2026-09-11T10:00:00.000Z" },
          { id: "sess-4", title: "4", provider: "codex", worktreeId: "wt-1", lastActiveAt: "2026-09-10T10:00:00.000Z" },
          { id: "sess-5", title: "5", provider: "codex", worktreeId: "wt-1", lastActiveAt: "2026-09-09T10:00:00.000Z" },
        ],
      };
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  };
  const stdoutChunks = [];
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runSessions(
      ["list", "controller", "--limit", "2"],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  const out = stdoutChunks.join("");
  assert.match(out, /sess-1/);
  assert.match(out, /sess-2/);
  assert.doesNotMatch(out, /sess-3/);
  assert.doesNotMatch(out, /sess-4/);
  assert.doesNotMatch(out, /sess-5/);
});

test("runSessions start forwards --parent on the POST body (issue #353)", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/api/projects")) {
      return {
        status: 200,
        json: async () => [{ id: "proj-uuid-1", name: "controller" }],
      };
    }
    return {
      status: 200,
      json: async () => ({
        sessionId: "sess-child",
        url: "controller://project/proj-uuid-1/worktree/wt-1/session/sess-child",
      }),
    };
  };
  try {
    await cli.runSessions(
      [
        "start",
        "controller",
        "spawn a child",
        "--worktree",
        "wt-1",
        "--parent",
        "sess-parent",
        "--title",
        "Child task",
      ],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  const postCall = calls.find(
    (c) => c.url === "http://controller.test/api/projects/proj-uuid-1/sessions"
  );
  assert.ok(postCall, "expected a POST to the sessions endpoint");
  assert.equal(postCall.init.method, "POST");
  const body = JSON.parse(postCall.init.body);
  assert.equal(body.parentId, "sess-parent");
  assert.equal(body.title, "Child task");
  assert.equal(body.worktreeId, "wt-1");
  assert.equal(body.message, "spawn a child");
});

test("parseSessions send builds a send payload with targetSessionId, fromSessionId, and message (issue #351)", async () => {
  const cli = await loadCli();
  const parsed = cli.parseSessions([
    "send",
    "sess-target",
    "Hello from coordinator",
    "--from",
    "sess-parent",
  ]);
  assert.equal(parsed.action, "send");
  assert.equal(parsed.targetSessionId, "sess-target");
  assert.equal(parsed.fromSessionId, "sess-parent");
  assert.deepEqual(parsed.body, { message: "Hello from coordinator" });
});

test("parseSessions send resolves --from self via $CONTROLLER_SESSION_ID (issue #351)", async () => {
  const cli = await loadCli();
  const savedEnv = process.env.CONTROLLER_SESSION_ID;
  process.env.CONTROLLER_SESSION_ID = "sess-self-coord";
  try {
    const parsed = cli.parseSessions([
      "send",
      "sess-target",
      "ping the child",
      "--from",
      "self",
    ]);
    assert.equal(parsed.fromSessionId, "sess-self-coord");
    assert.equal(parsed.body.message, "ping the child");
  } finally {
    if (savedEnv === undefined) delete process.env.CONTROLLER_SESSION_ID;
    else process.env.CONTROLLER_SESSION_ID = savedEnv;
  }
});

test("parseSessions send resolves a self target via $CONTROLLER_SESSION_ID", async () => {
  const cli = await loadCli();
  const savedEnv = process.env.CONTROLLER_SESSION_ID;
  process.env.CONTROLLER_SESSION_ID = "sess-self-target";
  try {
    const parsed = cli.parseSessions([
      "send",
      "self",
      "follow up with myself",
      "--from",
      "sess-parent",
    ]);
    assert.equal(parsed.targetSessionId, "sess-self-target");
    assert.equal(parsed.fromSessionId, "sess-parent");
  } finally {
    if (savedEnv === undefined) delete process.env.CONTROLLER_SESSION_ID;
    else process.env.CONTROLLER_SESSION_ID = savedEnv;
  }
});

test("parseSessions send surfaces a clear error when --from self has no env (issue #351)", async () => {
  const cli = await loadCli();
  const savedEnv = process.env.CONTROLLER_SESSION_ID;
  delete process.env.CONTROLLER_SESSION_ID;
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("EXIT");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(async () => {
      cli.parseSessions([
        "send",
        "sess-target",
        "ping the child",
        "--from",
        "self",
      ]);
    }, /EXIT/);
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
    if (savedEnv === undefined) delete process.env.CONTROLLER_SESSION_ID;
    else process.env.CONTROLLER_SESSION_ID = savedEnv;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /CONTROLLER_SESSION_ID/);
});

test("parseSessions send rejects a missing target (issue #351)", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("EXIT");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(async () => {
      cli.parseSessions(["send", "--from", "sess-parent", "hi"]);
    }, /EXIT/);
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /targetSessionId/);
});

test("parseSessions send keeps --flag-like tokens literal in the message body (issue #351 + #355)", async () => {
  const cli = await loadCli();
  // The prompt quotes `--json` — the leading `--` would otherwise be
  // mistaken for a flag. The `--` end-of-flags marker must let the
  // parser treat `--json` as literal message text. `--from` must
  // appear before the `--` marker so the parser can extract the
  // parent id from the flag args; after `--`, every token is part of
  // the message verbatim.
  const parsed = cli.parseSessions([
    "send",
    "sess-target",
    "--from",
    "sess-parent",
    "--",
    "--help me",
    "explain the --json flag",
  ]);
  assert.equal(parsed.body.message, "--help me explain the --json flag");
  assert.equal(parsed.fromSessionId, "sess-parent");
});

test("parseSessions children builds a children payload with the resolved parentId (issue #351)", async () => {
  const cli = await loadCli();
  const parsed = cli.parseSessions(["children", "sess-parent"]);
  assert.equal(parsed.action, "children");
  assert.equal(parsed.parentId, "sess-parent");
});

test("parseSessions children resolves 'self' via $CONTROLLER_SESSION_ID (issue #351)", async () => {
  const cli = await loadCli();
  const savedEnv = process.env.CONTROLLER_SESSION_ID;
  process.env.CONTROLLER_SESSION_ID = "sess-self-coord";
  try {
    const parsed = cli.parseSessions(["children", "self"]);
    assert.equal(parsed.parentId, "sess-self-coord");
  } finally {
    if (savedEnv === undefined) delete process.env.CONTROLLER_SESSION_ID;
    else process.env.CONTROLLER_SESSION_ID = savedEnv;
  }
});

test("parseSessions children rejects 'self' when the env var is unset (issue #351)", async () => {
  const cli = await loadCli();
  const savedEnv = process.env.CONTROLLER_SESSION_ID;
  delete process.env.CONTROLLER_SESSION_ID;
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("EXIT");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(async () => {
      cli.parseSessions(["children", "self"]);
    }, /EXIT/);
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
    if (savedEnv === undefined) delete process.env.CONTROLLER_SESSION_ID;
    else process.env.CONTROLLER_SESSION_ID = savedEnv;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /CONTROLLER_SESSION_ID/);
});

test("runSessions send posts to /api/sessions/<target>/send-from with the message body (issue #351)", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    // `runSessions` resolves the project from cwd first (matching
    // every other action), then dispatches. The send route is mounted
    // under `/api/sessions/:sessionId/send-from` and the project id
    // is unused — the stub just needs to return a project.
    if (String(url).includes("/api/projects?cwd=")) {
      return {
        status: 200,
        json: async () => ({ project: { id: "proj-from-cwd", name: "FromCwd" } }),
      };
    }
    return {
      status: 201,
      json: async () => ({
        eventId: "evt-123",
        parentSessionId: "sess-parent",
        parentTitle: "Coordinator",
      }),
    };
  };
  let stdoutText = "";
  const originalStdout = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    stdoutText += String(chunk);
    return true;
  };
  try {
    await cli.runSessions(
      [
        "send",
        "sess-target",
        "Hello from coordinator",
        "--from",
        "sess-parent",
      ],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  const postCall = calls.find(
    (c) => c.url === "http://controller.test/api/sessions/sess-target/send-from"
  );
  assert.ok(postCall, "expected a POST to the send-from endpoint");
  assert.equal(postCall.init.method, "POST");
  const body = JSON.parse(postCall.init.body);
  assert.equal(body.message, "Hello from coordinator");
  assert.equal(body.fromSessionId, "sess-parent");
  assert.match(stdoutText, /Enqueued send evt-123 on sess-target/);
});

test("runSessions send surfaces a non-2xx server error as a clear exit (issue #351)", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/api/projects?cwd=")) {
      return {
        status: 200,
        json: async () => ({ project: { id: "proj-from-cwd", name: "FromCwd" } }),
      };
    }
    return {
      status: 404,
      json: async () => ({ error: "Session not found" }),
    };
  };
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("EXIT");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(async () => {
      await cli.runSessions(
        [
          "send",
          "sess-missing",
          "x",
          "--from",
          "sess-parent",
        ],
        "http://controller.test"
      );
    }, /EXIT/);
  } finally {
    globalThis.fetch = originalFetch;
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /Session not found/);
});

test("runSessions children GETs /api/sessions/<parent>/children and prints one row per match (issue #351)", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/api/projects?cwd=")) {
      return {
        status: 200,
        json: async () => ({ project: { id: "proj-from-cwd", name: "FromCwd" } }),
      };
    }
    assert.equal(
      String(url),
      "http://controller.test/api/sessions/sess-parent/children"
    );
    return {
      status: 200,
      json: async () => ({
        parent: "sess-parent",
        children: [
          {
            id: "sess-child-1",
            title: "Plan the rollout",
            provider: "claude",
            status: "active",
          },
          {
            id: "sess-child-2",
            title: "(untitled)",
            provider: "codex",
            status: "queued",
          },
        ],
      }),
    };
  };
  let stdoutText = "";
  const originalStdout = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    stdoutText += String(chunk);
    return true;
  };
  try {
    await cli.runSessions(
      ["children", "sess-parent"],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  assert.match(stdoutText, /sess-child-1/);
  assert.match(stdoutText, /\[claude\]/);
  assert.match(stdoutText, /Plan the rollout/);
  assert.match(stdoutText, /sess-child-2/);
  assert.match(stdoutText, /\[codex\]/);
  assert.match(stdoutText, /status=queued/);
});

test("runSessions children prints 'No children.' for an empty parent (issue #351)", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/api/projects?cwd=")) {
      return {
        status: 200,
        json: async () => ({ project: { id: "proj-from-cwd", name: "FromCwd" } }),
      };
    }
    return {
      status: 200,
      json: async () => ({ parent: "sess-parent", children: [] }),
    };
  };
  let stdoutText = "";
  const originalStdout = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    stdoutText += String(chunk);
    return true;
  };
  try {
    await cli.runSessions(
      ["children", "sess-parent"],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  assert.match(stdoutText, /No children\./);
});

test("parseMonitor start accepts --on-line and forwards the pattern on the body (issue #351)", async () => {
  const cli = await loadCli();
  const parsed = cli.parseMonitor([
    "start",
    "sess-abc",
    "--description",
    "watch CI",
    "--command",
    "gh pr checks 42 --watch",
    "--on-line",
    "^\\[CI\\] (passed|failed)$",
  ]);
  assert.equal(parsed.action, "start");
  assert.equal(parsed.sessionId, "sess-abc");
  assert.equal(parsed.body.onLine, "^\\[CI\\] (passed|failed)$");
  assert.equal(parsed.body.description, "watch CI");
  assert.equal(parsed.body.command, "gh pr checks 42 --watch");
});

test("parseMonitor start omits --on-line from the body when it is absent (issue #351)", async () => {
  const cli = await loadCli();
  const parsed = cli.parseMonitor([
    "start",
    "sess-abc",
    "--description",
    "watch CI",
    "--command",
    "gh pr checks 42 --watch",
  ]);
  assert.equal("onLine" in parsed.body, false);
});

test("parseMonitor start rejects a blank --on-line pattern (issue #351)", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("EXIT");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(async () => {
      cli.parseMonitor([
        "start",
        "sess-abc",
        "--description",
        "watch CI",
        "--command",
        "echo",
        "--on-line",
        "",
      ]);
    }, /EXIT/);
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /--on-line/);
});

test("parseSessions monitor delegates to parseMonitor (issue #351 + #339 wiring)", async () => {
  const cli = await loadCli();
  const outer = cli.parseSessions([
    "monitor",
    "start",
    "sess-abc",
    "--description",
    "watch CI",
    "--command",
    "gh pr checks 42 --watch",
    "--on-line",
    "^\\[CI\\]",
  ]);
  assert.equal(outer.action, "monitor");
  const inner = cli.parseMonitor(outer.monitorArgv);
  assert.equal(inner.action, "start");
  assert.equal(inner.sessionId, "sess-abc");
  assert.equal(inner.body.onLine, "^\\[CI\\]");
});

test("parseSessions goal delegates to parseGoal (issue #339 + #377 wiring)", async () => {
  // Codex review of PR #377 (P1): before this wiring,
  // `controller sessions goal <subcommand>` fell through
  // `parseSessions`' `default:` case and exited with
  // `Unknown sessions command: goal`, so every goal form the agent
  // preamble and the unified `controller-sessions` skill teach
  // (including `goal set <self>`, `goal show <self>`) was
  // unreachable from the executable. This test pins the delegation:
  // the outer parser produces `action: "goal"` with `goalArgv` that
  // `parseGoal` then re-parses into the same shape the dedicated
  // `runGoal` dispatcher expects.
  const cli = await loadCli();
  const outer = cli.parseSessions([
    "goal",
    "set",
    "sess-abc",
    "--condition",
    "all CI checks pass",
    "--max-turns",
    "5",
  ]);
  assert.equal(outer.action, "goal");
  assert.deepEqual(outer.goalArgv, [
    "set",
    "sess-abc",
    "--condition",
    "all CI checks pass",
    "--max-turns",
    "5",
  ]);
  const inner = cli.parseGoal(outer.goalArgv);
  assert.equal(inner.action, "set");
  assert.equal(inner.sessionId, "sess-abc");
  assert.equal(inner.body.condition, "all CI checks pass");
  assert.equal(inner.body.maxTurns, 5);
});

test("parseSessions goal forwards 'self' through the delegation (issue #377)", async () => {
  // The two parsers compose: the outer `parseSessions` only knows
  // the surface exists; `parseGoal` resolves `self` via
  // `$CONTROLLER_SESSION_ID`. Verify the chain works end-to-end so
  // `controller sessions goal show self` (the natural usage the
  // preamble teaches) does not need a real session id at the call
  // site — the env var does the lookup, and the delegation does
  // not strip it.
  const cli = await loadCli();
  const savedEnv = process.env.CONTROLLER_SESSION_ID;
  process.env.CONTROLLER_SESSION_ID = "sess-self-goal-delegated";
  try {
    const outer = cli.parseSessions(["goal", "show", "self"]);
    assert.equal(outer.action, "goal");
    const inner = cli.parseGoal(outer.goalArgv);
    assert.equal(inner.action, "show");
    assert.equal(inner.sessionId, "sess-self-goal-delegated");
  } finally {
    if (savedEnv === undefined) delete process.env.CONTROLLER_SESSION_ID;
    else process.env.CONTROLLER_SESSION_ID = savedEnv;
  }
});

test("runMonitor start echoes the onLine pattern when the server returns it (issue #351)", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/api/projects?cwd=")) {
      return {
        status: 200,
        json: async () => ({ project: { id: "proj-from-cwd", name: "FromCwd" } }),
      };
    }
    assert.equal(
      String(url),
      "http://controller.test/api/sessions/sess-abc/monitors"
    );
    const sentBody = JSON.parse(String(init?.body));
    assert.equal(sentBody.onLine, "^\\[CI\\] (passed|failed)$");
    return {
      status: 201,
      json: async () => ({
        monitor: {
          id: "monitor-1",
          sessionId: "sess-abc",
          description: "watch CI",
          command: "gh pr checks 42 --watch",
          persistent: false,
          deadlineAt: null,
          startedAt: new Date().toISOString(),
          lineCount: 0,
          onLinePattern: "^\\[CI\\] (passed|failed)$",
        },
      }),
    };
  };
  let stdoutText = "";
  const originalStdout = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    stdoutText += String(chunk);
    return true;
  };
  try {
    await cli.runSessions(
      [
        "monitor",
        "start",
        "sess-abc",
        "--description",
        "watch CI",
        "--command",
        "gh pr checks 42 --watch",
        "--on-line",
        "^\\[CI\\] (passed|failed)$",
      ],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  assert.match(stdoutText, /Started monitor monitor-1/);
  assert.match(stdoutText, /onLine=/);
  // JSON.stringify doubles each backslash. The literal pattern
  // `^\[CI\] (passed|failed)$` (one backslash before each bracket)
  // serializes to `"^\\\\[CI\\\\] (passed|failed)$"`. Match the
  // substrings that survive double-escaping.
  assert.match(stdoutText, /\(passed\|failed\)/);
  assert.match(stdoutText, /\\\\\[CI\\\\\]/);
});

test("runSessions goal dispatches to the per-session goal route (issue #339 + #377 wiring)", async () => {
  // Codex review of PR #377 (P1): before this wiring,
  // `controller sessions goal show self` (and every other goal form)
  // exited at the `default:` branch in `runSessions` with
  // `Unknown sessions action: goal`. This test pins the end-to-end
  // dispatch: `runSessions(["goal", "show", "sess-abc"], ...)` must
  // reach the goal endpoint, not the wake / monitor / branch ones.
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const calls = [];
  const stdoutChunks = [];
  globalThis.fetch = async (url) => {
    calls.push({ url: String(url) });
    // `runSessions goal show` resolves the project from cwd (the
    // other `runSessions` actions all do), then GETs the per-session
    // goal route. Stub both shapes.
    if (String(url).includes("/api/projects?cwd=")) {
      return {
        status: 200,
        json: async () => ({ project: { id: "proj-from-cwd", name: "FromCwd" } }),
      };
    }
    return {
      status: 200,
      json: async () => ({
        goal: {
          sessionId: "sess-abc",
          condition: "all checks pass",
          maxTurns: 5,
          turnsEvaluated: 2,
          lastReason: "still going",
          setAt: "2026-06-26T08:00:00.000Z",
        },
      }),
    };
  };
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runSessions(["goal", "show", "sess-abc"], "http://controller.test");
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  const goalCall = calls.find((c) =>
    c.url.endsWith("/api/sessions/sess-abc/goal")
  );
  assert.ok(goalCall, "expected a GET to the per-session goal endpoint");
  const out = stdoutChunks.join("");
  assert.match(out, /condition="all checks pass"/);
  assert.match(out, /maxTurns=5/);
});

test("runMonitor start surfaces a 400 for an invalid --on-line pattern (issue #351)", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/api/projects?cwd=")) {
      return {
        status: 200,
        json: async () => ({ project: { id: "proj-from-cwd", name: "FromCwd" } }),
      };
    }
    return {
      status: 400,
      json: async () => ({ error: "Invalid --on-line pattern: /[unterminated/" }),
    };
  };
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("EXIT");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(async () => {
      await cli.runSessions(
        [
          "monitor",
          "start",
          "sess-abc",
          "--description",
          "watch CI",
          "--command",
          "echo",
          "--on-line",
          "/[unterminated/",
        ],
        "http://controller.test"
      );
    }, /EXIT/);
  } finally {
    globalThis.fetch = originalFetch;
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /Invalid --on-line pattern/);
});

// --- projects list (issue #370) ---

/* Stub `GET /api/projects` with the given registry. `projects list` is the
 * only caller, so any other URL is a bug in the code under test. */
function stubProjectRegistry(projects) {
  return async (url) => {
    if (String(url).endsWith("/api/projects")) {
      return { status: 200, json: async () => projects };
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  };
}

test("parseProjects list builds a list payload", async () => {
  const cli = await loadCli();
  assert.deepEqual(cli.parseProjects(["list"]), {
    action: "list",
    body: { json: false },
  });
  assert.deepEqual(cli.parseProjects(["list", "--json"]), {
    action: "list",
    body: { json: true },
  });
});

test("parseProjects list rejects an unknown flag with a clear error (issue #306)", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () => cli.parseProjects(["list", "--bogus"]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /Unknown flag for projects list/);
  assert.match(stderrText, /--bogus/);
  // The valid set is listed so the caller can fix the typo without
  // reading the source.
  assert.match(stderrText, /--json/);
});

test("parseProjects list rejects a stray positional (v1 has no filters)", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let stderrText = "";
  process.exit = () => {
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () => cli.parseProjects(["list", "controller"]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.match(stderrText, /takes no positional arguments/);
  assert.match(stderrText, /controller/);
});

test("parseProjects rejects an unknown subcommand", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let stderrText = "";
  process.exit = () => {
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () => cli.parseProjects(["create"]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.match(stderrText, /Unknown projects command: create/);
});

test("runProjects list prints one name-sorted row per project (issue #370)", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const stdoutChunks = [];
  // Deliberately out of order (and mixed case) so the assertion below
  // proves the CLI sorts rather than echoing the server's order.
  globalThis.fetch = stubProjectRegistry([
    {
      id: "proj-uuid-2",
      name: "Zephyr",
      path: "/Users/dev/zephyr",
      createdAt: "2026-02-01T00:00:00.000Z",
    },
    {
      id: "proj-uuid-1",
      name: "controller",
      path: "/Users/dev/controller",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastActiveAt: "2026-09-18T10:00:00.000Z",
    },
  ]);
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runProjects(["list"], "http://controller.test");
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  const lines = stdoutChunks.join("").trimEnd().split("\n");
  assert.equal(lines.length, 2);
  // Name-sorted, case-insensitively: `controller` before `Zephyr`.
  assert.equal(
    lines[0],
    "proj-uuid-1  controller  /Users/dev/controller  lastActive=2026-09-18T10:00:00.000Z"
  );
  // `lastActive=` is omitted entirely when the server doesn't know one,
  // rather than printed as an empty value.
  assert.equal(lines[1], "proj-uuid-2  Zephyr  /Users/dev/zephyr");
});

test("runProjects list --json emits NDJSON of the registry record (issue #370)", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const stdoutChunks = [];
  globalThis.fetch = stubProjectRegistry([
    {
      id: "proj-uuid-2",
      name: "zephyr",
      path: "/Users/dev/zephyr",
      createdAt: "2026-02-01T00:00:00.000Z",
      // Hydrated by the server from the project's `*.sh` files on every
      // read — script bodies, not registry fields, so they must not leak
      // into the NDJSON an agent pipes to `jq`.
      setupCommands: "npm install",
      runCommands: "npm run dev",
    },
    {
      id: "proj-uuid-1",
      name: "controller",
      path: "/Users/dev/controller",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastActiveAt: "2026-09-18T10:00:00.000Z",
    },
  ]);
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runProjects(["list", "--json"], "http://controller.test");
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  const lines = stdoutChunks.join("").trimEnd().split("\n");
  assert.equal(lines.length, 2);
  // One JSON object per line, in the same name-sorted order as the
  // human view, so `jq` and the terminal agree.
  assert.deepEqual(JSON.parse(lines[0]), {
    id: "proj-uuid-1",
    name: "controller",
    path: "/Users/dev/controller",
    createdAt: "2026-01-01T00:00:00.000Z",
    lastActiveAt: "2026-09-18T10:00:00.000Z",
  });
  assert.deepEqual(JSON.parse(lines[1]), {
    id: "proj-uuid-2",
    name: "zephyr",
    path: "/Users/dev/zephyr",
    createdAt: "2026-02-01T00:00:00.000Z",
  });
});

test("runProjects list prints 'No projects match.' for an empty registry (issue #370)", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const stdoutChunks = [];
  globalThis.fetch = stubProjectRegistry([]);
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runProjects(["list"], "http://controller.test");
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  assert.equal(stdoutChunks.join(""), "No projects match.\n");
});

test("runProjects list --json emits nothing for an empty registry (issue #370)", async () => {
  // Mirrors the `sessions list` split from PR #354's review: the
  // human-only empty-state copy would break a `jq` / `wc -l` pipeline
  // on a legitimately empty registry.
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const stdoutChunks = [];
  globalThis.fetch = stubProjectRegistry([]);
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runProjects(["list", "--json"], "http://controller.test");
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  assert.equal(stdoutChunks.join(""), "");
});

test("controller --help lists the projects subcommand (issue #370)", async () => {
  // Acceptance criterion 4: the USAGE block has to advertise the new
  // subcommand in the same shape as its two siblings, otherwise an agent
  // reading `--help` never learns it exists. `main()` isn't exported, so
  // this one runs the CLI as a real child process — `--help` short-circuits
  // before `getServerUrl()`, so no running server is needed.
  const { execFileSync } = await import("node:child_process");
  const out = execFileSync(
    process.execPath,
    [path.join(repoRoot, "cli", "controller"), "--help"],
    { encoding: "utf-8" }
  );
  assert.match(out, /controller projects list \[--json\]/);
  assert.match(out, /controller worktrees list \[<project>\]/);
  assert.match(out, /controller sessions list \[<project>\]/);
  assert.match(out, /controller sessions collisions/);
  assert.match(out, /controller sessions repair/);
});

/*
 * Issue #437: the `controller sessions collisions` and
 * `controller sessions repair <id>` surfaces. Both delegate to
 * the `/api/sessions/...` routes introduced alongside #437 and
 * are tested with the same `globalThis.fetch` stub the other
 * tests use.
 */

test("runCollisions GETs the collision report and prints one row per collision", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const calls = [];
  const stdoutChunks = [];
  globalThis.fetch = async (url) => {
    calls.push({ url: String(url) });
    return {
      status: 200,
      json: async () => ({
        reports: [
          {
            sessionId: "shared-1",
            owner: {
              worktreeId: "wt-feature",
              worktreeName: "feature",
              worktreePath: "/tmp/feature",
              session: { lastActiveAt: "2026-10-17T19:34:10.000Z" },
              eventsSize: 1024,
            },
            candidates: [
              {
                worktreeId: "wt-feature",
                worktreeName: "feature",
                worktreePath: "/tmp/feature",
                session: { lastActiveAt: "2026-10-17T19:34:10.000Z" },
                eventsSize: 1024,
              },
              {
                worktreeId: "wt-main",
                worktreeName: "main",
                worktreePath: "/tmp/main",
                session: { lastActiveAt: "2026-10-16T04:15:21.000Z" },
                eventsSize: 800,
              },
            ],
          },
        ],
      }),
    };
  };
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runCollisions([], "http://controller.test");
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/api\/sessions\/collisions$/);
  const out = stdoutChunks.join("");
  assert.match(out, /shared-1/);
  assert.match(out, /owner=feature/);
  assert.match(out, /main@2026-10-16 04:15:21/);
});

test("runCollisions prints 'No collisions.' when the report is empty", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  globalThis.fetch = async () => ({
    status: 200,
    json: async () => ({ reports: [] }),
  });
  const stdoutChunks = [];
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runCollisions([], "http://controller.test");
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  assert.match(stdoutChunks.join(""), /No collisions\./);
});

test("runRepair validates the --owner worktree id against the server's collision report", async () => {
  // Pre-flight: the CLI must ask the server for the collision
  // report before committing, so a typo in --owner is caught
  // locally with a clear error rather than as a 400 from the
  // server.
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStderr = process.stderr.write.bind(process.stderr);
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push({ url: String(url) });
    return {
      status: 200,
      json: async () => ({
        report: {
          sessionId: "shared-1",
          owner: { worktreeId: "wt-feature" },
          candidates: [
            { worktreeId: "wt-feature" },
            { worktreeId: "wt-main" },
          ],
        },
      }),
    };
  };
  const stderrChunks = [];
  process.stderr.write = (chunk) => {
    stderrChunks.push(String(chunk));
    return true;
  };
  let exitCalled = false;
  const originalExit = process.exit;
  process.exit = (code) => {
    exitCalled = true;
    throw new Error(`exit(${code})`);
  };
  try {
    await assert.rejects(
      () =>
        cli.runRepair(
          ["shared-1", "--owner", "wt-typo"],
          "http://controller.test"
        ),
      /exit/
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stderr.write = originalStderr;
    process.exit = originalExit;
  }
  assert.ok(exitCalled, "CLI must exit non-zero on bad --owner");
  assert.match(
    stderrChunks.join(""),
    /--owner wt-typo is not one of the colliding stores/
  );
  assert.equal(calls.length, 1, "preflight must call the diagnostic route exactly once");
  assert.match(calls[0].url, /\/api\/sessions\/shared-1\/collision$/);
});

test("runRepair --dry-run preflights but does not POST the repair", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method });
    return {
      status: 200,
      json: async () => ({
        report: {
          sessionId: "shared-1",
          owner: { worktreeId: "wt-feature" },
          candidates: [
            { worktreeId: "wt-feature" },
            { worktreeId: "wt-main" },
          ],
        },
      }),
    };
  };
  const stdoutChunks = [];
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runRepair(
      ["shared-1", "--owner", "wt-main", "--dry-run"],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  assert.equal(calls.length, 1, "dry-run must only call the diagnostic route");
  assert.equal(calls[0].method, undefined, "diagnostic route is a GET, not a POST");
  assert.match(stdoutChunks.join(""), /Would keep wt-main as the owner and quarantine \[wt-feature\]/);
});

test("runRepair POSTs the action=pick-owner payload and prints the manifest path", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method, body: init?.body });
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (body.action) {
      return {
        status: 200,
        json: async () => ({
          manifest: {
            runId: "2026-10-17T19-34-10-abc123",
            sessionId: "shared-1",
            ownerWorktreeId: body.ownerWorktreeId,
            quarantined: [
              { worktreeId: "wt-main" },
              { worktreeId: "wt-other" },
            ],
            preserved: [{ worktreeId: "wt-feature" }],
            repairedAt: "2026-10-17T19:34:10.000Z",
          },
        }),
      };
    }
    return {
      status: 200,
      json: async () => ({
        report: {
          sessionId: "shared-1",
          owner: { worktreeId: "wt-feature" },
          candidates: [
            { worktreeId: "wt-feature" },
            { worktreeId: "wt-main" },
            { worktreeId: "wt-other" },
          ],
        },
      }),
    };
  };
  const stdoutChunks = [];
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runRepair(
      ["shared-1", "--owner", "wt-feature"],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  assert.equal(calls.length, 2, "must preflight + POST the repair");
  assert.match(calls[0].url, /\/api\/sessions\/shared-1\/collision$/);
  assert.match(calls[1].url, /\/api\/sessions\/shared-1\/repair$/);
  const repairBody = JSON.parse(calls[1].body);
  assert.equal(repairBody.action, "pick-owner");
  assert.equal(repairBody.ownerWorktreeId, "wt-feature");
  assert.match(stdoutChunks.join(""), /Repaired shared-1/);
  assert.match(stdoutChunks.join(""), /kept wt-feature/);
  assert.match(stdoutChunks.join(""), /quarantined 2 store copies/);
});

test("sessions list uses event size before lexical ID for tied timestamps", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalWrite = process.stdout.write;
  try {
    for (const reverse of [false, true]) {
      const chunks = [];
      process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
      globalThis.fetch = async (url) => {
        const route = new URL(url);
        let result;
        if (route.pathname === "/api/projects") result = [{ id: "proj", name: "demo" }];
        else if (route.pathname.endsWith("/worktrees")) result = (reverse ? ["z", "a"] : ["a", "z"]).map((id) => ({ id }));
        else if (route.pathname.endsWith("/sessions")) {
          const id = route.searchParams.get("worktreeId");
          result = [{ id: "shared", worktreeId: id, lastActiveAt: "2026-10-17T10:00:00.000Z",
            duplicates: [{ worktreeId: id === "a" ? "z" : "a", eventsSize: id === "a" ? 900 : 100 }] }];
        } else throw new Error(`Unexpected URL: ${url}`);
        return { status: 200, json: async () => result };
      };
      await cli.runSessions(["list", "demo", "--json"], "http://controller.test");
      const rows = chunks.join("").trim().split("\n").map((line) => JSON.parse(line));
      assert.equal(rows.length, 1);
      assert.equal(rows[0].worktreeId, "z");
    }
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalWrite;
  }
});

// ---------------------------------------------------------------------------
// sessions on-radar + focus-action commands (issue #322)
// ---------------------------------------------------------------------------
//
// `sessions on-radar` is the CLI's bridge to the sidebar's focus queue.
// It walks every worktree of one project (or every project, with
// `--all-projects`), filters the session summaries to entries with
// `focusPinnedAt` set, sorts ascending by `focusPinnedAt ?? createdAt`,
// and prints one row per session. The companion `pin` / `unpin` /
// `done` subcommands wrap the existing focus-action routes so a
// scheduled agent can maintain its own queue from the shell.

test("parseSessions on-radar maps to an on-radar action and forwards --all-projects / --json", async () => {
  const cli = await loadCli();
  // No flags, no positional: just one project, the cwd-resolved one.
  assert.deepEqual(cli.parseSessions(["on-radar"]), {
    project: "",
    action: "on-radar",
    allProjects: false,
    json: false,
  });
  // Explicit project positional.
  assert.deepEqual(cli.parseSessions(["on-radar", "demo"]), {
    project: "demo",
    action: "on-radar",
    allProjects: false,
    json: false,
  });
  // Flags can land before or after the project positional — when
  // the project follows a flag, the top-of-function strip can't see
  // it (same shape as `sessions list` for the flag-first form), but
  // the runner resolves from cwd as a fallback, which is fine for
  // the no-project case.
  assert.deepEqual(cli.parseSessions(["on-radar", "--all-projects"]), {
    project: "",
    action: "on-radar",
    allProjects: true,
    json: false,
  });
  // When the project positional comes first, it lands in the
  // `project` field; flags can come after.
  assert.deepEqual(
    cli.parseSessions(["on-radar", "demo", "--json", "--all-projects"]),
    {
      project: "demo",
      action: "on-radar",
      allProjects: true,
      json: true,
    }
  );
});

test("parseSessions on-radar rejects unknown flags with a clear error", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () => cli.parseSessions(["on-radar", "--frobnicate"]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /Unknown flag for sessions on-radar/);
  assert.match(stderrText, /--frobnicate/);
});

test("parseSessions pin/unpin/done accept <project> and <sessionId> positionals", async () => {
  const cli = await loadCli();
  assert.deepEqual(cli.parseSessions(["pin", "demo", "sess-xyz"]), {
    project: "demo",
    action: "pin",
    sessionId: "sess-xyz",
  });
  assert.deepEqual(cli.parseSessions(["unpin", "demo", "sess-xyz"]), {
    project: "demo",
    action: "unpin",
    sessionId: "sess-xyz",
  });
  assert.deepEqual(cli.parseSessions(["done", "demo", "sess-xyz"]), {
    project: "demo",
    action: "done",
    sessionId: "sess-xyz",
  });
  // <project> is optional — the single positional becomes the session id.
  assert.deepEqual(cli.parseSessions(["pin", "sess-xyz"]), {
    project: "",
    action: "pin",
    sessionId: "sess-xyz",
  });
});

test("parseSessions pin/unpin/done require a <sessionId> positional", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(async () => cli.parseSessions(["pin"]), /__exit__/);
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /sessions pin requires a <sessionId>/);
});

test("parseSessions pin/unpin/done reject unknown flags (they only take --worktree)", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    // `--frobnicate` is not a known flag for `pin` (only `--worktree`
    // is). The two positionals (`demo`, `sess-xyz`) are otherwise
    // valid, but the unknown flag should trip the assertion first.
    await assert.rejects(
      async () =>
        cli.parseSessions(["pin", "demo", "sess-xyz", "--frobnicate", "yes"]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  // The error should explain why — these commands don't accept flags.
  assert.match(stderrText, /Unknown flag for sessions pin/);
  assert.match(stderrText, /--frobnicate/);
});

test("parseSessions pin/unpin/done accept --worktree to disambiguate the session", async () => {
  const cli = await loadCli();
  assert.deepEqual(
    cli.parseSessions(["pin", "controller", "sess-xyz", "--worktree", "wt-1"]),
    {
      project: "controller",
      action: "pin",
      sessionId: "sess-xyz",
      worktreeId: "wt-1",
    }
  );
  // --worktree can land before the positional sessionId, which is the
  // shape a scheduled agent ends up in when piping out of `on-radar`.
  // Crucially, the worktree value (`wt-1`) must not be mistaken for
  // the project — the filter below strips `--worktree` AND its value
  // before counting positionals.
  assert.deepEqual(
    cli.parseSessions(["unpin", "--worktree", "wt-1", "sess-xyz"]),
    {
      project: "",
      action: "unpin",
      sessionId: "sess-xyz",
      worktreeId: "wt-1",
    }
  );
});

test("runSessions on-radar filters to focusPinnedAt sessions and prints them in the sidebar's order", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const calls = [];
  const stdoutChunks = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).endsWith("/api/projects")) {
      return {
        status: 200,
        json: async () => [{ id: "proj-uuid-2", name: "demo" }],
      };
    }
    if (String(url).endsWith("/api/runtimes")) {
      // No live sessions in this fixture — every row falls into
      // the "finished" bucket and sorts by `lastActiveAt` asc.
      return {
        status: 200,
        json: async () => ({ sessions: [], persistedAttentionReady: true }),
      };
    }
    if (String(url).endsWith("/api/projects/proj-uuid-2/worktrees")) {
      return {
        status: 200,
        json: async () => [
          { id: "wt-1", name: "main", branch: "main", isMain: true, path: "/tmp/wt/main" },
        ],
      };
    }
    if (
      String(url).startsWith(
        "http://controller.test/api/projects/proj-uuid-2/sessions?worktreeId="
      )
    ) {
      return {
        status: 200,
        json: async () => [
          // Not pinned — must be filtered out.
          {
            id: "sess-c",
            title: "no-pin",
            worktreeId: "wt-1",
            focusPinnedAt: undefined,
            createdAt: "2026-06-26T08:00:00.000Z",
            lastActiveAt: "2026-06-26T08:30:00.000Z",
            provider: "codex",
          },
          // Pinned second-oldest — second in the output.
          {
            id: "sess-b",
            title: "second",
            worktreeId: "wt-1",
            focusPinnedAt: "2026-06-26T09:00:00.000Z",
            createdAt: "2026-06-26T08:00:00.000Z",
            lastActiveAt: "2026-06-26T09:30:00.000Z",
            provider: "claude",
          },
          // Pinned oldest — first in the output.
          {
            id: "sess-a",
            title: "first",
            worktreeId: "wt-1",
            focusPinnedAt: "2026-06-26T08:00:00.000Z",
            createdAt: "2026-06-26T08:00:00.000Z",
            lastActiveAt: "2026-06-26T08:30:00.000Z",
            provider: "codex",
          },
          // Pinned newest — third in the output.
          {
            id: "sess-d",
            title: "newest",
            worktreeId: "wt-1",
            focusPinnedAt: "2026-06-26T10:00:00.000Z",
            createdAt: "2026-06-26T08:00:00.000Z",
            lastActiveAt: "2026-06-26T10:30:00.000Z",
            provider: "anita",
          },
        ],
      };
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  };
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runSessions(["on-radar", "demo"], "http://controller.test");
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  // The runner hits /api/projects (for name resolution) and then
  // /worktrees (the same walker `sessions list` uses for cross-
  // worktree discovery).
  assert.ok(calls.some((c) => c.endsWith("/api/projects")));
  assert.ok(
    calls.some((c) => c.endsWith("/api/projects/proj-uuid-2/worktrees"))
  );
  const out = stdoutChunks.join("");
  // Three pinned rows, in ascending pin order.
  assert.match(out, /sess-a  first/);
  assert.match(out, /sess-b  second/);
  assert.match(out, /sess-d  newest/);
  // The unpinned session is filtered out.
  assert.ok(!out.includes("sess-c"), `expected sess-c to be filtered out, got: ${out}`);
  // Order: sess-a must appear before sess-b which must appear before sess-d.
  const ai = out.indexOf("sess-a");
  const bi = out.indexOf("sess-b");
  const di = out.indexOf("sess-d");
  assert.ok(
    ai >= 0 && bi >= 0 && di >= 0 && ai < bi && bi < di,
    `unexpected order in: ${out}`
  );
  // Each row exposes the (project, worktree, session) tuple a session-start
  // needs to re-enter the session.
  assert.match(out, /project=proj-uuid-2 \(demo\)/);
  assert.match(out, /worktree=wt-1/);
  // Provider + timestamps so an agent can rank visits.
  assert.match(out, /provider=codex/);
  assert.match(out, /pinned=2026-06-26T08:00:00\.000Z/);
});

test("runSessions on-radar prints 'No sessions on radar.' when nothing is pinned", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/api/projects")) {
      return { status: 200, json: async () => [{ id: "proj-uuid-2", name: "demo" }] };
    }
    if (String(url).endsWith("/api/runtimes")) {
      return {
        status: 200,
        json: async () => ({ sessions: [], persistedAttentionReady: true }),
      };
    }
    if (String(url).endsWith("/api/projects/proj-uuid-2/worktrees")) {
      return {
        status: 200,
        json: async () => [{ id: "wt-1", name: "main", isMain: true }],
      };
    }
    return {
      status: 200,
      // Only unpinned sessions on the only worktree.
      json: async () => [
        {
          id: "sess-x",
          title: "not pinned",
          worktreeId: "wt-1",
          focusPinnedAt: undefined,
          createdAt: "2026-06-26T08:00:00.000Z",
          lastActiveAt: "2026-06-26T08:30:00.000Z",
          provider: "codex",
        },
      ],
    };
  };
  const stdoutChunks = [];
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runSessions(["on-radar", "demo"], "http://controller.test");
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  // Exact copy from the sidebar — agents grep for it.
  assert.deepEqual(stdoutChunks.join(""), "No sessions on radar.\n");
});

test("runSessions on-radar --json emits a JSON array (no human-readable rows)", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/api/projects")) {
      return { status: 200, json: async () => [{ id: "proj-uuid-2", name: "demo" }] };
    }
    if (String(url).endsWith("/api/runtimes")) {
      return {
        status: 200,
        json: async () => ({ sessions: [], persistedAttentionReady: true }),
      };
    }
    if (String(url).endsWith("/api/projects/proj-uuid-2/worktrees")) {
      return {
        status: 200,
        json: async () => [{ id: "wt-1", name: "main", isMain: true }],
      };
    }
    return {
      status: 200,
      json: async () => [
        {
          id: "sess-a",
          title: "first",
          worktreeId: "wt-1",
          focusPinnedAt: "2026-06-26T08:00:00.000Z",
          createdAt: "2026-06-26T08:00:00.000Z",
          lastActiveAt: "2026-06-26T08:30:00.000Z",
          provider: "codex",
        },
      ],
    };
  };
  const stdoutChunks = [];
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runSessions(["on-radar", "demo", "--json"], "http://controller.test");
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  // The output must be valid JSON the agent can pipe into jq / node.
  const parsed = JSON.parse(stdoutChunks.join(""));
  assert.ok(Array.isArray(parsed));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].sessionId, "sess-a");
  assert.equal(parsed[0].projectId, "proj-uuid-2");
  assert.equal(parsed[0].worktreeId, "wt-1");
  assert.equal(parsed[0].title, "first");
  assert.equal(parsed[0].provider, "codex");
  assert.equal(parsed[0].focusPinnedAt, "2026-06-26T08:00:00.000Z");
});

test("runSessions on-radar --all-projects walks every project and merges the queues in sort order", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).endsWith("/api/projects")) {
      return {
        status: 200,
        json: async () => [
          { id: "proj-a", name: "alpha" },
          { id: "proj-b", name: "beta" },
        ],
      };
    }
    if (String(url).endsWith("/api/runtimes")) {
      return {
        status: 200,
        json: async () => ({ sessions: [], persistedAttentionReady: true }),
      };
    }
    if (String(url).endsWith("/api/projects/proj-a/worktrees")) {
      return {
        status: 200,
        json: async () => [{ id: "wt-a1", name: "main", isMain: true }],
      };
    }
    if (String(url).endsWith("/api/projects/proj-b/worktrees")) {
      return {
        status: 200,
        json: async () => [{ id: "wt-b1", name: "main", isMain: true }],
      };
    }
    if (String(url).includes("/api/projects/proj-a/sessions?")) {
      return {
        status: 200,
        json: async () => [
          // Older pin in proj-a — second overall.
          {
            id: "sess-a1",
            title: "a1",
            worktreeId: "wt-a1",
            focusPinnedAt: "2026-06-26T08:00:00.000Z",
            createdAt: "2026-06-26T08:00:00.000Z",
            lastActiveAt: "2026-06-26T08:30:00.000Z",
            provider: "codex",
          },
        ],
      };
    }
    if (String(url).includes("/api/projects/proj-b/sessions?")) {
      return {
        status: 200,
        json: async () => [
          // Newer pin in proj-b — first overall (after merging).
          {
            id: "sess-b1",
            title: "b1",
            worktreeId: "wt-b1",
            focusPinnedAt: "2026-06-26T07:00:00.000Z",
            createdAt: "2026-06-26T07:00:00.000Z",
            lastActiveAt: "2026-06-26T07:30:00.000Z",
            provider: "claude",
          },
        ],
      };
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  };
  const stdoutChunks = [];
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runSessions(
      ["on-radar", "--all-projects"],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  // The project list is hit once; both projects' worktrees and
  // session lists are walked.
  assert.ok(calls.filter((c) => c.endsWith("/api/projects")).length >= 1);
  assert.ok(
    calls.some((c) => c.endsWith("/api/projects/proj-a/worktrees"))
  );
  assert.ok(
    calls.some((c) => c.endsWith("/api/projects/proj-b/worktrees"))
  );
  const out = stdoutChunks.join("");
  // Merged and sorted by pin time across projects: b1 (07:00) before
  // a1 (08:00).
  const bIdx = out.indexOf("sess-b1");
  const aIdx = out.indexOf("sess-a1");
  assert.ok(
    bIdx >= 0 && aIdx >= 0 && bIdx < aIdx,
    `expected b1 before a1 in: ${out}`
  );
  // Both projects are present in the output so the agent can
  // disambiguate when a session moves between projects (issue #322).
  assert.match(out, /project=proj-a \(alpha\)/);
  assert.match(out, /project=proj-b \(beta\)/);
});

test("runSessions on-radar surfaces worktree-list errors as a non-zero exit", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/api/projects")) {
      return { status: 200, json: async () => [{ id: "proj-uuid-2", name: "demo" }] };
    }
    return {
      status: 404,
      json: async () => ({ error: "Project not found" }),
    };
  };
  try {
    await assert.rejects(
      async () =>
        cli.runSessions(["on-radar", "demo"], "http://controller.test"),
      /__exit__/
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /Project not found/);
});

test("runSessions pin POSTs to the focus-pin route and prints a confirmation", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const calls = [];
  const stdoutChunks = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/api/projects")) {
      return { status: 200, json: async () => [{ id: "proj-uuid-1", name: "controller" }] };
    }
    if (
      String(url) ===
      "http://controller.test/api/projects/proj-uuid-1/sessions/sess-xyz/focus-pin"
    ) {
      return {
        status: 200,
        json: async () => ({
          id: "sess-xyz",
          focusPinnedAt: "2026-06-26T08:00:00.000Z",
        }),
      };
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  };
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runSessions(
      ["pin", "controller", "sess-xyz"],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  const pinCall = calls.find(
    (c) =>
      c.url ===
      "http://controller.test/api/projects/proj-uuid-1/sessions/sess-xyz/focus-pin"
  );
  assert.ok(pinCall, "expected a POST to the focus-pin endpoint");
  assert.equal(pinCall.init.method, "POST");
  assert.match(stdoutChunks.join(""), /Pinned session sess-xyz\./);
});

test("runSessions pin forwards --worktree as ?worktreeId= on the focus-action route", async () => {
  // The on-radar output prints the worktree id for every session, so
  // a scheduled agent can pipe it straight into `--worktree` to
  // disambiguate when the session lives on a non-main worktree
  // (issue #322). Without the query string, the focus-action route
  // defaults to the project's main worktree and silently 404s.
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/api/projects")) {
      return { status: 200, json: async () => [{ id: "proj-uuid-1", name: "controller" }] };
    }
    if (
      String(url) ===
      "http://controller.test/api/projects/proj-uuid-1/sessions/sess-xyz/focus-pin?worktreeId=wt-2"
    ) {
      return {
        status: 200,
        json: async () => ({
          id: "sess-xyz",
          focusPinnedAt: "2026-06-26T08:00:00.000Z",
        }),
      };
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  };
  process.stdout.write = () => true;
  try {
    await cli.runSessions(
      ["pin", "controller", "sess-xyz", "--worktree", "wt-2"],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  const pinCall = calls.find(
    (c) =>
      c.url ===
      "http://controller.test/api/projects/proj-uuid-1/sessions/sess-xyz/focus-pin?worktreeId=wt-2"
  );
  assert.ok(pinCall, "expected a POST with worktreeId query");
  assert.equal(pinCall.init.method, "POST");
});

test("runSessions unpin and done POST to the right focus-action routes", async () => {
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/api/projects")) {
      return { status: 200, json: async () => [{ id: "proj-uuid-1", name: "controller" }] };
    }
    return { status: 200, json: async () => ({ id: "sess-xyz" }) };
  };
  process.stdout.write = () => true;
  try {
    await cli.runSessions(
      ["unpin", "controller", "sess-xyz"],
      "http://controller.test"
    );
    await cli.runSessions(
      ["done", "controller", "sess-xyz"],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  assert.ok(
    calls.some(
      (c) =>
        c.url ===
        "http://controller.test/api/projects/proj-uuid-1/sessions/sess-xyz/focus-unpin"
    ),
    `expected focus-unpin call; got ${JSON.stringify(calls.map((c) => c.url))}`
  );
  assert.ok(
    calls.some(
      (c) =>
        c.url ===
        "http://controller.test/api/projects/proj-uuid-1/sessions/sess-xyz/focus-done"
    ),
    `expected focus-done call; got ${JSON.stringify(calls.map((c) => c.url))}`
  );
});

test("runSessions on-radar preserves the queried worktree for legacy sessions whose persisted state omits worktreeId (PR review, issue #322)", async () => {
  // Codex review (issue #322) caught a regression in the first
  // version: the CLI copied `session.worktreeId` off the summary
  // and dropped sessions whose persisted `SessionState.worktreeId`
  // was `undefined` even when the per-worktree endpoint found them.
  // The follow-up `pin <sessionId>` would then default to the main
  // worktree and 404. The fix is to stamp the queried worktree id
  // onto each row at fetch time so legacy sessions stay actionable
  // and the round-trip can pass `--worktree` automatically.
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const stdoutChunks = [];
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/api/projects")) {
      return { status: 200, json: async () => [{ id: "proj-uuid-2", name: "demo" }] };
    }
    if (String(url).endsWith("/api/runtimes")) {
      return {
        status: 200,
        json: async () => ({ sessions: [], persistedAttentionReady: true }),
      };
    }
    if (String(url).endsWith("/api/projects/proj-uuid-2/worktrees")) {
      return {
        status: 200,
        json: async () => [
          { id: "wt-1", name: "main", isMain: true },
          // The legacy session lives on this worktree, not main.
          { id: "wt-2", name: "feature", isMain: false },
        ],
      };
    }
    if (
      String(url) ===
      "http://controller.test/api/projects/proj-uuid-2/sessions?worktreeId=wt-1"
    ) {
      return { status: 200, json: async () => [] };
    }
    if (
      String(url) ===
      "http://controller.test/api/projects/proj-uuid-2/sessions?worktreeId=wt-2"
    ) {
      return {
        status: 200,
        // No `worktreeId` on the persisted session — this is the
        // legacy shape the regression caught. The CLI should still
        // know it came from wt-2 because the walker stamped it.
        json: async () => [
          {
            id: "sess-legacy",
            title: "Legacy",
            // worktreeId deliberately omitted
            focusPinnedAt: "2026-06-26T08:00:00.000Z",
            createdAt: "2026-06-26T08:00:00.000Z",
            lastActiveAt: "2026-06-26T08:30:00.000Z",
            status: "exited",
            provider: "codex",
          },
        ],
      };
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  };
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runSessions(["on-radar", "demo"], "http://controller.test");
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  const out = stdoutChunks.join("");
  // The row should report the queried worktree (wt-2), not `?`.
  assert.match(out, /worktree=wt-2 \(feature\)/);
  // And the legacy session id should still be there.
  assert.match(out, /sess-legacy  Legacy/);
});

test("runSessions on-radar --json stamps queriedWorktree on legacy sessions (PR review, issue #322)", async () => {
  // Mirror of the human-readable test above for the JSON path. The
  // pinned-session row must carry the queried worktree id so an
  // agent piping the output into a follow-up `pin` can read the
  // worktree straight out of the row and round-trip it.
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const stdoutChunks = [];
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/api/projects")) {
      return { status: 200, json: async () => [{ id: "proj-uuid-2", name: "demo" }] };
    }
    if (String(url).endsWith("/api/runtimes")) {
      return {
        status: 200,
        json: async () => ({ sessions: [], persistedAttentionReady: true }),
      };
    }
    if (String(url).endsWith("/api/projects/proj-uuid-2/worktrees")) {
      return {
        status: 200,
        json: async () => [{ id: "wt-2", name: "feature", isMain: false }],
      };
    }
    if (
      String(url) ===
      "http://controller.test/api/projects/proj-uuid-2/sessions?worktreeId=wt-2"
    ) {
      return {
        status: 200,
        json: async () => [
          {
            id: "sess-legacy",
            title: "Legacy",
            focusPinnedAt: "2026-06-26T08:00:00.000Z",
            createdAt: "2026-06-26T08:00:00.000Z",
            lastActiveAt: "2026-06-26T08:30:00.000Z",
            status: "exited",
            provider: "codex",
          },
        ],
      };
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  };
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runSessions(
      ["on-radar", "demo", "--json"],
      "http://controller.test"
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  const parsed = JSON.parse(stdoutChunks.join(""));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].worktreeId, "wt-2");
  assert.equal(parsed[0].worktreeName, "feature");
});

test("runSessions on-radar puts live sessions last and orders the rest by lastActiveAt (PR review, issue #322)", async () => {
  // Codex review (issue #322) caught two iterations of this sort:
  // first the CLI bucketed by `focusPinnedAt ?? createdAt` (wrong —
  // the sidebar's `sortFocusQueue` actually buckets by state and
  // then sorts by recency); then the CLI bucketed by
  // `status === "running"` (also wrong — the server only ever
  // writes `status: "active"` for new/resumed sessions and never
  // updates it on completion, see `server/routes/sessions.ts:1075,
  // 1891, 2784`). The live-activity signal lives in the runtime
  // snapshot at `GET /api/runtimes`. The CLI fetches that once and
  // joins by `sessionId` to bucket live vs. finished; live sessions
  // go last (matching the sidebar's running-last bucket), finished
  // sessions sort by `lastActiveAt` asc.
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const stdoutChunks = [];
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/api/projects")) {
      return { status: 200, json: async () => [{ id: "proj-uuid-2", name: "demo" }] };
    }
    if (String(url).endsWith("/api/runtimes")) {
      // `sess-running` is the only currently-active session in
      // this fixture. `sess-fresh` and `sess-old` are NOT in the
      // runtime snapshot, so they fall into the "finished" bucket
      // regardless of the (uniformly `"active"`) value of their
      // persisted `status` field.
      return {
        status: 200,
        json: async () => ({
          sessions: [
            {
              sessionId: "sess-running",
              active: true,
              provider: "anita",
            },
          ],
          persistedAttentionReady: true,
        }),
      };
    }
    if (String(url).endsWith("/api/projects/proj-uuid-2/worktrees")) {
      return {
        status: 200,
        json: async () => [{ id: "wt-1", name: "main", isMain: true }],
      };
    }
    if (
      String(url) ===
      "http://controller.test/api/projects/proj-uuid-2/sessions?worktreeId=wt-1"
    ) {
      return {
        status: 200,
        // Note: every session has `status: "active"` because the
        // server only ever writes that literal — the bucket signal
        // comes from the runtime snapshot, not from this field.
        json: async () => [
          {
            id: "sess-running",
            title: "Running",
            worktreeId: "wt-1",
            focusPinnedAt: "2026-06-26T10:00:00.000Z",
            createdAt: "2026-06-26T10:00:00.000Z",
            lastActiveAt: "2026-06-26T10:30:00.000Z",
            status: "active",
            provider: "anita",
          },
          {
            id: "sess-fresh",
            title: "Fresh",
            worktreeId: "wt-1",
            focusPinnedAt: "2026-06-26T09:00:00.000Z",
            createdAt: "2026-06-26T09:00:00.000Z",
            lastActiveAt: "2026-06-26T09:30:00.000Z",
            status: "active",
            provider: "claude",
          },
          {
            id: "sess-old",
            title: "Old",
            worktreeId: "wt-1",
            focusPinnedAt: "2026-06-26T08:00:00.000Z",
            createdAt: "2026-06-26T08:00:00.000Z",
            lastActiveAt: "2026-06-26T08:30:00.000Z",
            status: "active",
            provider: "codex",
          },
        ],
      };
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  };
  process.stdout.write = (chunk) => {
    stdoutChunks.push(String(chunk));
    return true;
  };
  try {
    await cli.runSessions(["on-radar", "demo"], "http://controller.test");
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
  }
  const out = stdoutChunks.join("");
  const oldIdx = out.indexOf("sess-old");
  const freshIdx = out.indexOf("sess-fresh");
  const runningIdx = out.indexOf("sess-running");
  assert.ok(
    oldIdx >= 0 && freshIdx >= 0 && runningIdx >= 0,
    `expected all three rows in: ${out}`
  );
  // Finished bucket: oldest lastActiveAt first.
  assert.ok(
    oldIdx < freshIdx,
    `expected sess-old before sess-fresh in finished bucket, got: ${out}`
  );
  // Live bucket: AFTER the finished bucket, even though the
  // running session is the most recent.
  assert.ok(
    freshIdx < runningIdx,
    `expected finished bucket before live bucket, got: ${out}`
  );
});

test("runSessions on-radar surfaces runtime-snapshot errors as a non-zero exit (PR review, issue #322)", async () => {
  // The runtime snapshot is the source of the live-activity
  // signal the bucket relies on. A 5xx here would silently
  // collapse every session into the "finished" bucket — exactly
  // the misleading-success case the per-worktree error fix
  // guards against. Surface the error instead.
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/api/projects")) {
      return { status: 200, json: async () => [{ id: "proj-uuid-2", name: "demo" }] };
    }
    if (String(url).endsWith("/api/runtimes")) {
      return { status: 500, json: async () => ({ error: "Runtime store offline" }) };
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  };
  try {
    await assert.rejects(
      async () =>
        cli.runSessions(["on-radar", "demo"], "http://controller.test"),
      /__exit__/
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /Runtime store offline/);
});

test("parseSessions on-radar finds the project positional regardless of flag order (PR review, issue #322)", async () => {
  // The P1 review (commit 1802929c) caught that the previous
  // "first bare token only" extraction missed `on-radar --json demo`
  // because the flag was at index 0. The fix splits `rest` into
  // flags + positionals, so the project can land anywhere.
  const cli = await loadCli();
  // Project first (the shape that was already working).
  assert.deepEqual(cli.parseSessions(["on-radar", "demo"]), {
    project: "demo",
    action: "on-radar",
    allProjects: false,
    json: false,
  });
  // Flag first, project after — this was the regression.
  assert.deepEqual(cli.parseSessions(["on-radar", "--json", "demo"]), {
    project: "demo",
    action: "on-radar",
    allProjects: false,
    json: true,
  });
  // Multiple flags, project between them.
  assert.deepEqual(
    cli.parseSessions(["on-radar", "--all-projects", "demo", "--json"]),
    {
      project: "demo",
      action: "on-radar",
      allProjects: true,
      json: true,
    }
  );
});

test("parseSessions on-radar rejects more than one positional (PR review, issue #322)", async () => {
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    // Two project positionals — on-radar takes at most one.
    await assert.rejects(
      async () => cli.parseSessions(["on-radar", "demo1", "demo2"]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /at most <project>/);
  assert.match(stderrText, /demo1/);
  assert.match(stderrText, /demo2/);
});

test("runSessions on-radar surfaces per-worktree session-list errors instead of silently skipping (PR review, issue #322)", async () => {
  // The P2 review (commit 1802929c) caught that a feature-worktree
  // session-list 404 would silently drop the worktree from the
  // queue, leaving pinned sessions on that worktree unprocessed.
  // The fix is to `fail()` on the per-worktree error so a
  // scheduled sweep treats it as an error, not as "queue empty".
  const cli = await loadCli();
  const originalFetch = globalThis.fetch;
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/api/projects")) {
      return { status: 200, json: async () => [{ id: "proj-uuid-2", name: "demo" }] };
    }
    if (String(url).endsWith("/api/runtimes")) {
      return {
        status: 200,
        json: async () => ({ sessions: [], persistedAttentionReady: true }),
      };
    }
    if (String(url).endsWith("/api/projects/proj-uuid-2/worktrees")) {
      return {
        status: 200,
        json: async () => [
          { id: "wt-1", name: "main", isMain: true },
          { id: "wt-2", name: "feature", isMain: false },
        ],
      };
    }
    if (
      String(url) ===
      "http://controller.test/api/projects/proj-uuid-2/sessions?worktreeId=wt-1"
    ) {
      return { status: 200, json: async () => [] };
    }
    if (
      String(url) ===
      "http://controller.test/api/projects/proj-uuid-2/sessions?worktreeId=wt-2"
    ) {
      return {
        status: 500,
        json: async () => ({ error: "Worktree not accessible" }),
      };
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  };
  try {
    await assert.rejects(
      async () =>
        cli.runSessions(["on-radar", "demo"], "http://controller.test"),
      /__exit__/
    );
  } finally {
    globalThis.fetch = originalFetch;
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  // The error surfaces the server's message so the agent can
  // diagnose which worktree failed (the fallback "Failed to list
  // sessions for worktree wt-2" is suppressed when the server
  // returns its own `error` field, which is the right behavior —
  // we just need the *server's* error to be visible).
  assert.match(stderrText, /Worktree not accessible/);
});

test("parseSessions pin/unpin/done reject --worktree as the last token (PR review, issue #322)", async () => {
  // The P2 review (commit 1802929c) caught that
  // `pin sess-xyz --worktree` parsed to `worktreeId: undefined`
  // and would silently fall back to the main worktree on a
  // non-main-worktree session — same root cause as the legacy
  // worktree bug, but triggered by a malformed invocation rather
  // than a missing persisted field. The fix is a clear "value
  // required" error at parse time.
  const cli = await loadCli();
  const originalExit = process.exit;
  const originalStderr = process.stderr.write.bind(process.stderr);
  let exitCode = null;
  let stderrText = "";
  process.exit = (code) => {
    exitCode = code;
    throw new Error("__exit__");
  };
  process.stderr.write = (chunk) => {
    stderrText += String(chunk);
    return true;
  };
  try {
    await assert.rejects(
      async () => cli.parseSessions(["pin", "sess-xyz", "--worktree"]),
      /__exit__/
    );
  } finally {
    process.exit = originalExit;
    process.stderr.write = originalStderr;
  }
  assert.equal(exitCode, 1);
  assert.match(stderrText, /--worktree/);
  // The error should explain the shape, not just name the flag.
  assert.match(stderrText, /value/);
});

test("parseSessions pin/unpin/done accept --worktree followed by a non-flag value (regression, PR review, issue #322)", async () => {
  // Mirror of the test above for the well-formed shape — the fix
  // must not regress the existing happy paths.
  const cli = await loadCli();
  assert.deepEqual(
    cli.parseSessions(["pin", "controller", "sess-xyz", "--worktree", "wt-1"]),
    {
      project: "controller",
      action: "pin",
      sessionId: "sess-xyz",
      worktreeId: "wt-1",
    }
  );
  // The flag can land before the sessionId, and the value can
  // follow it correctly even when interleaved with positionals.
  assert.deepEqual(
    cli.parseSessions(["unpin", "--worktree", "wt-1", "sess-xyz"]),
    {
      project: "",
      action: "unpin",
      sessionId: "sess-xyz",
      worktreeId: "wt-1",
    }
  );
});
