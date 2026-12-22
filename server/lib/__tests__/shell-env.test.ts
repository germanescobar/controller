import test from "node:test";
import assert from "node:assert/strict";
import {
  mergePathEntries,
  childProcessEnv,
  CONTROLLER_INTERNAL_ENV,
  shellQuote,
  formatEnvAssignments,
} from "../shell-env.js";

test("mergePathEntries keeps existing entries first and appends new ones", () => {
  const merged = mergePathEntries("/usr/bin:/bin", "/opt/homebrew/bin:/usr/bin");
  assert.equal(merged, "/usr/bin:/bin:/opt/homebrew/bin");
});

test("mergePathEntries dedupes within and across inputs", () => {
  const merged = mergePathEntries("/a:/a:/b", "/b:/c:/c");
  assert.equal(merged, "/a:/b:/c");
});

test("mergePathEntries ignores empty segments", () => {
  const merged = mergePathEntries("/a::/b", ":/c:");
  assert.equal(merged, "/a:/b:/c");
});

test("mergePathEntries handles an empty current path", () => {
  const merged = mergePathEntries("", "/usr/local/bin:/usr/bin");
  assert.equal(merged, "/usr/local/bin:/usr/bin");
});

test("childProcessEnv strips Controller's internal runtime vars", () => {
  const saved = { ...process.env };
  try {
    process.env.PORT = "4500";
    process.env.NODE_ENV = "production";
    process.env.SERVE_CLIENT_DIST = "1";
    process.env.CLIENT_DIST_DIR = "/app/dist/client";
    process.env.PATH = "/usr/bin";

    const env = childProcessEnv();

    for (const key of CONTROLLER_INTERNAL_ENV) {
      assert.equal(key in env, false, `${key} should be stripped`);
    }
    assert.equal(env.PATH, "/usr/bin");
  } finally {
    process.env = saved;
  }
});

test("childProcessEnv drops the launching agent's session identity (issue #566)", () => {
  const saved = { ...process.env };
  try {
    process.env.CONTROLLER_SESSION_ID = "outer-session";
    process.env.CONTROLLER_TASK_ID = "outer-task";
    process.env.CONTROLLER_TASK_COMMENT_LAUNCH_TOKEN = "outer-token";

    const inherited = childProcessEnv();
    assert.equal("CONTROLLER_SESSION_ID" in inherited, false);
    assert.equal("CONTROLLER_TASK_ID" in inherited, false);
    assert.equal("CONTROLLER_TASK_COMMENT_LAUNCH_TOKEN" in inherited, false);

    const stamped = childProcessEnv({ CONTROLLER_SESSION_ID: "own-session", CONTROLLER_TASK_ID: "own-task" });
    assert.equal(stamped.CONTROLLER_SESSION_ID, "own-session");
    assert.equal(stamped.CONTROLLER_TASK_ID, "own-task");
    assert.equal("CONTROLLER_TASK_COMMENT_LAUNCH_TOKEN" in stamped, false);
  } finally {
    process.env = saved;
  }
});

test("childProcessEnv layers extra vars over the cleaned env", () => {
  const saved = { ...process.env };
  try {
    process.env.NODE_ENV = "production";
    process.env.PATH = "/usr/bin";

    const env = childProcessEnv({ NODE_ENV: "test", GIT_TERMINAL_PROMPT: "0" });

    // An explicit extra value wins even over a stripped key.
    assert.equal(env.NODE_ENV, "test");
    assert.equal(env.GIT_TERMINAL_PROMPT, "0");
    assert.equal(env.PATH, "/usr/bin");
  } finally {
    process.env = saved;
  }
});

test("childProcessEnv drops undefined values", () => {
  const saved = { ...process.env };
  try {
    process.env.DEFINED_VAR = "yes";
    delete process.env.MAYBE_UNDEFINED;

    const env = childProcessEnv();

    assert.equal(env.DEFINED_VAR, "yes");
    assert.equal("MAYBE_UNDEFINED" in env, false);
  } finally {
    process.env = saved;
  }
});

test("shellQuote wraps the value in single quotes and escapes embedded ones", () => {
  assert.equal(shellQuote("plain"), "'plain'");
  assert.equal(shellQuote("with spaces"), "'with spaces'");
  assert.equal(shellQuote("it's"), "'it'\\''s'");
});

test("formatEnvAssignments renders KEY='value' pairs space-separated", () => {
  assert.equal(
    formatEnvAssignments({ A: "1", B: "two words" }),
    "A='1' B='two words'"
  );
  // Values with embedded single quotes must still be safe shell tokens.
  assert.equal(
    formatEnvAssignments({ GREETING: "hi y'all" }),
    "GREETING='hi y'\\''all'"
  );
});
