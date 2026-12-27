import assert from "node:assert/strict";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { projectStoreDir } from "../paths.js";
import { eventsFilePath } from "../sessions.js";
import { aggregateUsage, readMeasurements, type Measurement } from "../provider-usage.js";
import { sessionUsage } from "../session-usage.js";
import { estimateUsd } from "../token-pricing.js";
import { plantSession, withTaskFixture } from "./task-fixtures.js";

const start = Date.parse("2026-01-02T00:00:00Z");
const end = start + 86_400_000;
const iso = (time: number) => new Date(time).toISOString();
const worktrees = [{ id: "main", name: "main", isMain: true }];

test("Claude 5.6 standard rates include cache reads and both write lifetimes", () => {
  const million = 1_000_000;
  const empty = { input: 0, cached: 0, output: 0, writes: 0, hourWrites: 0 };
  for (const [model, rates] of [
    ["claude-opus-5-6", [4, 20, 0.2, 5, 8]],
    ["claude-sonnet-5-6", [2, 10, 0.1, 2.5, 4]],
  ] as const) {
    const requests = [
      { input: million }, { output: million }, { cached: million },
      { writes: million }, { writes: million, hourWrites: million },
    ];
    assert.deepEqual(requests.map(tokens => estimateUsd(model, { ...empty, ...tokens })), rates);
  }
});

test("Codex reads the branched thread, counts usage once, and prices the logged model per request", async () => {
  await withTaskFixture(worktrees, async fixture => {
    const home = path.join(fixture.home, "codex");
    const old = process.env.CODEX_HOME;
    process.env.CODEX_HOME = home;
    try {
      const tree = fixture.worktreePath("main");
      const id = "branch";
      plantSession(fixture, "main", { id, createdAt: iso(start - 1), firstMessage: "private" });
      writeFileSync(path.join(projectStoreDir(tree), "sessions", id + ".json"), JSON.stringify({
        id, providerThreadId: "thread", provider: "codex", model: "saved", createdAt: iso(start - 1),
      }));
      const context = (model: string) => ({ timestamp: iso(start - 1), type: "turn_context", payload: { model } });
      const usage = (time: number, total: number, input = 1000, cached = 700, output = 20) => ({
        timestamp: iso(time), type: "event_msg", payload: { type: "token_count", info: {
          total_token_usage: { total_tokens: total },
          last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output,
            reasoning_output_tokens: 5, cache_write_input_tokens: 0 },
        } },
      });
      writeLog(path.join(home, "sessions/2026/01/01/rollout-2026-01-01T20-00-00-thread.jsonl"), [
        context("gpt-6.2-sol"), usage(start - 1, 1020), usage(start, 1020),
        usage(start, 2040), usage(start, 2040, 0, 0, 0),
        context("unlisted"), usage(end - 1, 3060), usage(end, 4080),
      ]);
      const [row] = await sessionUsage(start, end);
      assert.equal(row.lastActivity, end - 1);
      assert.equal(row.prompts, 0);
      assert.equal(row.model, "saved");
      assert.deepEqual(row.tokens, [
        { model: "gpt-6.2-sol", input: 300, cached: 700, writes: 0, output: 20, costUsd: 0.00087 },
        { model: "unlisted", input: 300, cached: 700, writes: 0, output: 20, costUsd: null },
      ]);
      assert.doesNotMatch(JSON.stringify(row), /private|thread|token_count/);
    } finally {
      if (old === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = old;
    }
  });
});

test("Claude keeps final counters and the first timestamp regardless of duplicate log order", async () => {
  await withTaskFixture(worktrees, async fixture => {
    const complete = path.join(fixture.home, "repo/thread.jsonl");
    const stale = path.join(fixture.home, "copy/thread.jsonl");
    const model = "claude-opus-5-5";
    const block = (time: number, output: number) => ({
      timestamp: iso(time), sessionId: "thread", type: "assistant",
      message: { id: "msg", model, usage: { input_tokens: 100, output_tokens: output } },
    });
    for (const finalTime of [start, start + 2]) {
      writeLog(complete, [block(start, 1), block(finalTime, 100)]);
      writeLog(stale, [block(start, 1), block(Math.min(start + 1, finalTime), 2)]);
      for (const files of [[complete, stale], [stale, complete]]) {
        const requests = new Map<string, Measurement>();
        await readMeasurements(files, "claude", "thread", null, end, requests);
        const usage = aggregateUsage(requests.values(), start, end);
        assert.deepEqual(usage, {
          lastActivity: start,
          tokens: [{ model, input: 100, cached: 0, writes: 0, output: 100, costUsd: 0.0024 }],
        });
      }
    }
  });
});

test("Claude counts distinct assistant messages and prices separate cache write durations", async () => {
  await withTaskFixture(worktrees, async fixture => {
    const old = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = fixture.home;
    try {
      const id = "claude-session";
      plantSession(fixture, "main", { id, createdAt: iso(start - 1) });
      const block = {
        timestamp: iso(start), sessionId: id, type: "assistant",
        message: { id: "msg", model: "claude-opus-5-5", usage: {
          input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 200,
          cache_creation_input_tokens: 50, cache_creation: { ephemeral_1h_input_tokens: 30 },
        } },
      };
      writeLog(path.join(fixture.home, "projects/repo", id + ".jsonl"), [
        block, block, { ...block, sessionId: "another" },
        { ...block, message: { ...block.message, id: "msg2" } },
      ]);
      writeLog(path.join(fixture.home, "projects/another-store", id + ".jsonl"), [
        block, { ...block, message: { ...block.message, id: "msg3" } },
      ]);
      const [row] = await sessionUsage(start, end);
      assert.deepEqual(row.tokens, [
        { model: "claude-opus-5-5", input: 300, cached: 600, writes: 150, output: 30, costUsd: 0.00294 },
      ]);
    } finally {
      if (old === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = old;
    }
  });
});

test("Anita uses saved model rates and skips missing, copied and invalid counters", async () => {
  await withTaskFixture(worktrees, async fixture => {
    const id = "anita-session";
    const tree = fixture.worktreePath("main");
    const model = "ollama-cloud/minimax-m3.1-flash";
    plantSession(fixture, "main", { id, createdAt: iso(start), firstMessage: "seed" });
    writeFileSync(path.join(projectStoreDir(tree), "sessions", id + ".json"), JSON.stringify({
      id, provider: "anita", model, createdAt: iso(start),
    }));
    assert.deepEqual((await sessionUsage(start, end))[0].tokens, []);
    const event = {
      timestamp: iso(start), sessionId: id, type: "assistant_response", id: "turn",
      data: { usage: { inputTokens: 1000, cachedTokens: 800, outputTokens: 20 } },
    };
    writeLog(path.join(tree, ".anita/events", id + ".jsonl"), [
      event, event, { ...event, id: "source", sessionId: "other" },
      { ...event, id: "bad", data: { usage: { inputTokens: 1, cachedTokens: 2, outputTokens: 3 } } },
    ]);
    assert.deepEqual((await sessionUsage(start, end))[0].tokens, [
      { model, input: 200, cached: 800, writes: 0, output: 20, costUsd: 0.000054 },
    ]);
  });
});

test("Anita usage at midnight counts without in-range Controller activity", async () => {
  await withTaskFixture(worktrees, async fixture => {
    const tree = fixture.worktreePath("main");
    const id = "native-only";
    const model = "ollama-cloud/minimax-m3";
    const before = iso(start - 1);
    plantSession(fixture, "main", { id, createdAt: before, firstMessage: "yesterday" });
    writeFileSync(path.join(projectStoreDir(tree), "sessions", id + ".json"), JSON.stringify({
      id, provider: "anita", model, createdAt: before, lastActiveAt: before,
    }));
    const event = {
      timestamp: iso(start), sessionId: id, type: "assistant_response", id: "inside",
      data: { usage: { inputTokens: 100, outputTokens: 20 } },
    };
    writeLog(path.join(tree, ".anita/events", id + ".jsonl"), [
      event, { ...event, id: "outside", timestamp: iso(end) },
    ]);
    const rows = await sessionUsage(start, end, fixture.projectId);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].tokens, [
      { model, input: 100, cached: 0, writes: 0, output: 20, costUsd: 0.000108 },
    ]);
    assert.equal(rows[0].lastActivity, start);
    assert.equal(rows[0].prompts + rows[0].toolCalls + rows[0].failures, 0);
    utimesSync(eventsFilePath(tree, id), new Date(before), new Date(before));
    assert.deepEqual(await sessionUsage(start, end, fixture.projectId), rows);
    assert.deepEqual(await sessionUsage(start + 1, end), []);
    assert.deepEqual(await sessionUsage(start, end, "other-project"), []);
  });
});

test("long context applies above 272k including cached input and cache writes", () => {
  const counts = { input: 1000, cached: 270000, writes: 1000, hourWrites: 0, output: 100 };
  assert.equal(estimateUsd("gpt-6.3-astra", counts), 0.13);
  assert.equal(estimateUsd("gpt-6.3-astra", { ...counts, input: 1001 }), 0.258016);
  assert.equal(estimateUsd(null, counts), null);
});

function writeLog(file: string, events: object[]) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, events.map(e => JSON.stringify(e)).join("\n") + "\n{partial");
}
