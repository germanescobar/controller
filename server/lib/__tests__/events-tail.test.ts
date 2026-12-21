import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { appendEvent, eventsFilePath, getEvents, getEventsTail, readEventHistory, readEventHistoryTail, type AgentEvent } from "../sessions.js";
import { projectStoreDir } from "../paths.js";

/*
 * Tests for the tail-paginated events helper introduced in issue #404.
 * The default `GET /:projectId/sessions/:sessionId/events` endpoint used
 * to ship the full deduped transcript on every open; this helper is the
 * server-side counterpart of the paginated open path. The full-transcript
 * endpoint is unchanged and still covered by `user-message-dedupe.test.ts`
 * and `anita-transcript-persistence.test.ts`.
 */

/* Runs `run` against a fresh temp project + isolated Controller home. */
function withTempProject(run: (projectPath: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "events-tail-"));
  const home = mkdtempSync(path.join(os.tmpdir(), "orch-home-"));
  const prevHome = process.env.CONTROLLER_HOME;
  process.env.CONTROLLER_HOME = home;
  return run(dir).finally(() => {
    if (prevHome === undefined) delete process.env.CONTROLLER_HOME;
    else process.env.CONTROLLER_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });
}

function makeEvent(index: number, overrides: Partial<AgentEvent> = {}): AgentEvent {
  return {
    id: overrides.id ?? `evt-${index}`,
    sessionId: "s-tail",
    timestamp: new Date(2026, 0, 1, 0, 0, index).toISOString(),
    type: "user_message",
    data: { text: `turn ${index}` },
    ...overrides,
  };
}

test("getEventsTail honors the requested limit and returns events in chronological order", async () => {
  await withTempProject(async (projectPath) => {
    const sessionId = "s-tail-honors-limit";
    for (let i = 0; i < 20; i++) {
      await appendEvent(projectPath, sessionId, makeEvent(i));
    }
    const tail = await getEventsTail(projectPath, sessionId, { limit: 5 });
    assert.equal(tail.length, 5);
    assert.deepEqual(
      tail.map((e) => e.data.text),
      ["turn 15", "turn 16", "turn 17", "turn 18", "turn 19"],
    );
  });
});

test("getEventsTail returns the full transcript when the file is smaller than the limit", async () => {
  await withTempProject(async (projectPath) => {
    const sessionId = "s-tail-smaller-than-limit";
    await appendEvent(projectPath, sessionId, makeEvent(0));
    await appendEvent(projectPath, sessionId, makeEvent(1));
    const tail = await getEventsTail(projectPath, sessionId, { limit: 50 });
    assert.equal(tail.length, 2);
    assert.deepEqual(
      tail.map((e) => e.data.text),
      ["turn 0", "turn 1"],
    );
  });
});

test("getEventsTail returns the empty array when the events file does not exist", async () => {
  await withTempProject(async (projectPath) => {
    const tail = await getEventsTail(projectPath, "no-such-session", { limit: 10 });
    assert.deepEqual(tail, []);
  });
});

test("getEventsTail returns the empty array when the events file is empty", async () => {
  await withTempProject(async (projectPath) => {
    const sessionId = "s-tail-empty-file";
    // Manually create the file so it's present-but-empty (no appendEvent
    // call would create it without content; we want to exercise the
    // empty-file branch of the read path).
    const store = projectStoreDir(projectPath);
    mkdirSync(path.join(store, "events"), { recursive: true });
    writeFileSync(path.join(store, "events", `${sessionId}.jsonl`), "");
    const tail = await getEventsTail(projectPath, sessionId, { limit: 10 });
    assert.deepEqual(tail, []);
  });
});

test("getEventsTail rejects a non-positive limit", async () => {
  await withTempProject(async (projectPath) => {
    await assert.rejects(
      () => getEventsTail(projectPath, "any", { limit: 0 }),
      /positive limit/,
    );
    await assert.rejects(
      () => getEventsTail(projectPath, "any", { limit: -5 }),
      /positive limit/,
    );
  });
});

test("getEventsTail skips malformed tail lines without dropping the page size", async () => {
  await withTempProject(async (projectPath) => {
    const sessionId = "s-tail-malformed";
    await appendEvent(projectPath, sessionId, makeEvent(0));
    await appendEvent(projectPath, sessionId, makeEvent(1));
    // Append a half-written JSON line on its own line, then a valid
    // line. The helper should skip the malformed line and still return
    // as much of the requested page as it can.
    const { appendFileSync } = await import("node:fs");
    const store = projectStoreDir(projectPath);
    const filePath = path.join(store, "events", `${sessionId}.jsonl`);
    appendFileSync(filePath, '{"id":"evt-broken","sessionId":"s-tail-malformed"\n');
    await appendEvent(projectPath, sessionId, makeEvent(2, { id: "evt-2-good" }));
    const tail = await getEventsTail(projectPath, sessionId, { limit: 10 });
    // The broken line is skipped; the three well-formed lines survive.
    assert.equal(tail.length, 3);
    assert.deepEqual(
      tail.map((e) => e.id),
      ["evt-0", "evt-1", "evt-2-good"],
    );
  });
});

test("getEventsTail honors ?before= and returns the lines OLDER than the anchor", async () => {
  await withTempProject(async (projectPath) => {
    const sessionId = "s-tail-before";
    for (let i = 0; i < 10; i++) {
      await appendEvent(projectPath, sessionId, makeEvent(i, { id: `evt-${i}` }));
    }
    // `before=evt-5` returns the events *older* than the anchor in
    // file order — the page the client prepends to its
    // currently-loaded page (which ends at the anchor). With 10
    // events the five events strictly older than evt-5 are
    // evt-0..evt-4.
    const tail = await getEventsTail(projectPath, sessionId, {
      limit: 10,
      before: "evt-5",
    });
    assert.deepEqual(
      tail.map((e) => e.id),
      ["evt-0", "evt-1", "evt-2", "evt-3", "evt-4"],
    );
  });
});

test("getEventsTail ?before= with a small limit returns up to `limit` older events", async () => {
  await withTempProject(async (projectPath) => {
    const sessionId = "s-tail-before-trim";
    for (let i = 0; i < 10; i++) {
      await appendEvent(projectPath, sessionId, makeEvent(i, { id: `evt-${i}` }));
    }
    // Ask for 3 events older than evt-8. The 8 events strictly
    // older than evt-8 are evt-0..evt-7; capped to 3 = the 3
    // OLDEST — wait, no: the route expects the page that ends
    // *just before* the anchor, so the 3 events *immediately*
    // before evt-8: evt-5, evt-6, evt-7.
    const tail = await getEventsTail(projectPath, sessionId, {
      limit: 3,
      before: "evt-8",
    });
    assert.deepEqual(
      tail.map((e) => e.id),
      ["evt-5", "evt-6", "evt-7"],
    );
  });
});

test("getEventsTail ?before= on a long transcript reads back to the anchor + `limit` older lines", async () => {
  // Regression for the codex review P1 finding: a 1000-event file
  // with `before=` near the head used to return only 2 older lines
  // because the read loop stopped after `limit + overlap` lines
  // from EOF, which fell short of the anchor. After the fix the
  // read continues until the anchor is found, so the page is sized
  // correctly even when the anchor sits far from EOF.
  await withTempProject(async (projectPath) => {
    const sessionId = "s-tail-before-long";
    for (let i = 0; i < 1000; i++) {
      await appendEvent(
        projectPath,
        sessionId,
        makeEvent(i, { id: `evt-${i}` }),
      );
    }
    // Anchor at evt-500; `limit=100`. The 100 events strictly
    // older than evt-500 are evt-400..evt-499 — the window's
    // oldest 100 events before the anchor.
    const tail = await getEventsTail(projectPath, sessionId, {
      limit: 100,
      before: "evt-500",
    });
    assert.equal(tail.length, 100);
    assert.deepEqual(
      tail.map((e) => e.id),
      Array.from({ length: 100 }, (_, i) => `evt-${400 + i}`),
    );
  });
});

test("getEventsTail rejects an empty `before` value", async () => {
  await withTempProject(async (projectPath) => {
    await assert.rejects(
      () => getEventsTail(projectPath, "any", { limit: 5, before: "" }),
      /non-empty event id/,
    );
  });
});

test("getEventsTail reads correctly when the line size spans a 64KiB chunk boundary", async () => {
  // Stress the chunked backward-reader: a single line larger than the
  // 64KiB read chunk forces the reader to assemble the line across two
  // reads. Pad the payload so the line is just over 64KiB.
  await withTempProject(async (projectPath) => {
    const sessionId = "s-tail-bigline";
    const padding = "x".repeat(70 * 1024);
    await appendEvent(
      projectPath,
      sessionId,
      makeEvent(0, { id: "evt-huge", data: { text: padding } }),
    );
    await appendEvent(projectPath, sessionId, makeEvent(1, { id: "evt-small" }));
    const tail = await getEventsTail(projectPath, sessionId, { limit: 5 });
    assert.equal(tail.length, 2);
    assert.equal(tail[0].id, "evt-huge");
    assert.equal(tail[0].data.text, padding);
    assert.equal(tail[1].id, "evt-small");
  });
});
test("a torn tail survives append without swallowing the next event or shrinking pages", async () => {
  await withTempProject(async (dir) => {
    const id = "s-tail";
    const file = eventsFilePath(dir, id);
    mkdirSync(path.dirname(file), { recursive: true });
    const events = [makeEvent(1), makeEvent(2)];
    const damaged = events.map(e => JSON.stringify(e)).join("\r\n") + '\n{"id":"evt-1"';
    writeFileSync(file, damaged);
    assert.deepEqual(await getEvents(dir, id), events);
    assert.deepEqual(await readEventHistoryTail(dir, id, { limit: 2 }), { events, incomplete: true });
    await appendEvent(dir, id, makeEvent(3));
    const { readFile } = await import("node:fs/promises");
    assert.equal(await readFile(file, "utf8"), damaged + "\n" + JSON.stringify(makeEvent(3)) + "\n");
    assert.deepEqual(await readEventHistory(dir, id), { events: [...events, makeEvent(3)], incomplete: true });
    assert.deepEqual(await getEventsTail(dir, id, { limit: 2 }), [makeEvent(2), makeEvent(3)]);
    assert.deepEqual(await getEventsTail(dir, id, { limit: 2, before: "evt-3" }), events);
    assert.deepEqual(await getEventsTail(dir, id, { limit: 2, before: "evt-1" }), []);
  });
});

test("complete final JSON needs no newline and invalid envelopes cannot become receipts", async () => {
  await withTempProject(async (dir) => {
    const id = "s-tail";
    const file = eventsFilePath(dir, id);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "  \r\n" + JSON.stringify(makeEvent(1)));
    await appendEvent(dir, id, makeEvent(2));
    const events = [makeEvent(1), makeEvent(2)];
    assert.deepEqual(await readEventHistory(dir, id), { events, incomplete: false });
    writeFileSync(file, events.map(e => JSON.stringify(e)).join('\nnull\n{"id":"fake"}\n'));
    assert.deepEqual(await readEventHistory(dir, id), { events, incomplete: true });
    assert.deepEqual(await readEventHistoryTail(dir, id, { limit: 2 }), { events, incomplete: true });
  });
});
