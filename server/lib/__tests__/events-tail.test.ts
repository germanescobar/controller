import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { appendEvent, eventsFilePath, getEvents, getEventsTail, readEventHistory, readEventHistoryTail, type AgentEvent } from "../sessions.js";
import { projectStoreDir } from "../paths.js";
import { currentCursorScanWorker, findCursorLine } from "../event-cursor-scan.js";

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

/* Issue #561: cursor matching, stale cursors, truncation and repeated paging. */
function writeEvents(dir: string, id: string, events: unknown[], suffix = "\n"): string {
  const file = eventsFilePath(dir, id);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, events.map(e => typeof e === "string" ? e : JSON.stringify(e)).join("\n") + suffix);
  return file;
}

test("a nested data.id or quoted id never shadows the top-level cursor event", async () => {
  await withTempProject(async (dir) => {
    // Each newer event nests the previous ids (data.id and a nested string),
    // so the first byte match scanning backwards is never the anchor.
    const events = Array.from({ length: 32000 }, (_, i) => makeEvent(i, {
      type: "tool_result",
      data: { id: `evt-${i - 1}`, parent: { ref: `evt-${i - 2}` } },
    }));
    writeEvents(dir, "s-tail", events);
    const page = await getEventsTail(dir, "s-tail", { limit: 100, before: "evt-31000" });
    assert.deepEqual(page.map(e => e.id), events.slice(30900, 31000).map(e => e.id));
    const deep = await getEventsTail(dir, "s-tail", { limit: 100, before: "evt-100" });
    assert.deepEqual(deep.map(e => e.id), events.slice(0, 100).map(e => e.id));
  });
});

test("stale, nested-only and invalid-envelope cursors return an empty page", async () => {
  await withTempProject(async (dir) => {
    writeEvents(dir, "s-tail", [
      makeEvent(1),
      { id: "evt-broken", sessionId: "s-tail" },
      makeEvent(2, { data: { id: "evt-ghost" } }),
      makeEvent(3),
    ]);
    // A stale cursor scans the whole file, so it sees the damaged record.
    for (const before of ["evt-missing", "evt-ghost", "evt-broken", "turn 3"]) {
      assert.deepEqual(await readEventHistoryTail(dir, "s-tail", { limit: 5, before }), { events: [], incomplete: true }, before);
    }
    assert.deepEqual(await readEventHistoryTail(dir, "s-tail", { limit: 5, before: "evt-3" }), {
      events: [makeEvent(1), makeEvent(2, { data: { id: "evt-ghost" } })],
      incomplete: true,
    });
  });
});

test("an invalid record with the cursor id falls through to an older valid event", async () => {
  await withTempProject(async (dir) => {
    writeEvents(dir, "s-tail", [makeEvent(1), makeEvent(2), { id: "evt-2", data: [] }, makeEvent(3)]);
    assert.deepEqual(await readEventHistoryTail(dir, "s-tail", { limit: 5, before: "evt-2" }), { events: [makeEvent(1)], incomplete: true });
  });
});

test("damage between the cursor and EOF still marks valid and stale cursor pages incomplete", async () => {
  await withTempProject(async (dir) => {
    const older = makeEvent(1);
    const anchor = makeEvent(2);
    // Torn JSON and an invalid envelope newer than the anchor, in a file
    // large enough that the damage and the anchor sit in different windows.
    const filler = Array.from({ length: 400 }, (_, i) => makeEvent(100 + i, { data: { text: "z".repeat(300) } }));
    writeEvents(dir, "s-tail", [older, anchor, ...filler, '{"id":"evt-torn"']);
    assert.deepEqual(await readEventHistoryTail(dir, "s-tail", { limit: 1, before: "evt-2" }), { events: [older], incomplete: true });
    assert.deepEqual(await readEventHistoryTail(dir, "s-tail", { limit: 1, before: "evt-stale" }), { events: [], incomplete: true });
    writeEvents(dir, "s-tail", [older, anchor, { id: "evt-bad", data: {} }, ...filler]);
    assert.deepEqual(await readEventHistoryTail(dir, "s-tail", { limit: 1, before: "evt-2" }), { events: [older], incomplete: true });
    assert.deepEqual(await readEventHistoryTail(dir, "s-tail", { limit: 1, before: "evt-stale" }), { events: [], incomplete: true });
    // Damage older than the returned page is outside the scan and does not count.
    writeEvents(dir, "s-tail", ['{"torn"', older, anchor, ...filler]);
    assert.deepEqual(await readEventHistoryTail(dir, "s-tail", { limit: 1, before: "evt-2" }), { events: [older], incomplete: false });
    writeEvents(dir, "s-tail", [older, anchor, ...filler]);
    assert.deepEqual(await readEventHistoryTail(dir, "s-tail", { limit: 1, before: "evt-2" }), { events: [older], incomplete: false });
    assert.deepEqual(await readEventHistoryTail(dir, "s-tail", { limit: 1, before: "evt-stale" }), { events: [], incomplete: false });
  });
});

test("cursors survive truncation and torn records; a truncated-away cursor is stale", async () => {
  await withTempProject(async (dir) => {
    const events = Array.from({ length: 50 }, (_, i) => makeEvent(i));
    const file = writeEvents(dir, "s-tail", events);
    assert.equal((await getEventsTail(dir, "s-tail", { limit: 10, before: "evt-45" })).length, 10);
    // Truncate mid-record: evt-45 and newer are gone, leaving a torn line.
    const lines = events.slice(0, 40).map(e => JSON.stringify(e));
    writeFileSync(file, lines.join("\n") + "\n" + JSON.stringify(events[40]).slice(0, 20));
    assert.deepEqual(await getEventsTail(dir, "s-tail", { limit: 10, before: "evt-45" }), []);
    assert.deepEqual(await readEventHistoryTail(dir, "s-tail", { limit: 3, before: "evt-39" }), { events: events.slice(36, 39), incomplete: true });
    assert.deepEqual(await readEventHistoryTail(dir, "s-tail", { limit: 3 }), { events: events.slice(37, 40), incomplete: true });
    writeFileSync(file, "");
    assert.deepEqual(await getEventsTail(dir, "s-tail", { limit: 3, before: "evt-39" }), []);
    rmSync(file);
    assert.deepEqual(await getEventsTail(dir, "s-tail", { limit: 3, before: "evt-39" }), []);
  });
});

test("repeated paging walks the whole transcript exactly once", async () => {
  await withTempProject(async (dir) => {
    const events = Array.from({ length: 2500 }, (_, i) => makeEvent(i, { data: { id: `evt-${i + 1}`, text: "x".repeat(i % 300) } }));
    writeEvents(dir, "s-tail", events);
    const seen: AgentEvent[] = [];
    let before: string | undefined;
    for (;;) {
      const page = await getEventsTail(dir, "s-tail", { limit: 97, before });
      if (!page.length) break;
      seen.unshift(...page);
      before = page[0].id;
    }
    assert.deepEqual(seen, events);
    const concurrent = await Promise.all(["evt-2000", "evt-1000", "evt-10"].map(before => getEventsTail(dir, "s-tail", { limit: 5, before })));
    assert.deepEqual(concurrent.map(page => page[0].id), ["evt-1995", "evt-995", "evt-5"]);
  });
});

test("a cursor id straddling the 64KiB scan window and very long ids are found", async () => {
  await withTempProject(async (dir) => {
    const target = makeEvent(2, { id: "evt-straddle" });
    const targetLine = JSON.stringify(target);
    const needleStart = targetLine.indexOf('"evt-straddle"');
    const prefix = JSON.stringify(makeEvent(1)) + "\n";
    const fillerBase = JSON.stringify(makeEvent(3, { data: { text: "" } })).length;
    // Place the window edge (size - 64KiB) 3 bytes into the quoted id.
    const fillerLength = 65536 + needleStart + 3 - targetLine.length - 2 - fillerBase;
    const filler = makeEvent(3, { data: { text: "y".repeat(fillerLength) } });
    const file = writeEvents(dir, "s-tail", [makeEvent(1), target, filler]);
    const { statSync } = await import("node:fs");
    assert.equal(statSync(file).size - 65536, prefix.length + needleStart + 3);
    assert.deepEqual(await getEventsTail(dir, "s-tail", { limit: 5, before: "evt-straddle" }), [makeEvent(1)]);

    const longId = "L".repeat(200 * 1024);
    writeEvents(dir, "s-tail", [makeEvent(1), makeEvent(2, { id: longId }), makeEvent(3, { data: { id: longId } })]);
    assert.deepEqual(await getEventsTail(dir, "s-tail", { limit: 5, before: longId }), [makeEvent(1)]);
  });
});

test("a failed scanner's late exit cannot reject requests sent to its replacement", async () => {
  await withTempProject(async (dir) => {
    const events = Array.from({ length: 10 }, (_, i) => makeEvent(i));
    const path0 = writeEvents(dir, "s-tail", events);
    const { openSync, closeSync, statSync } = await import("node:fs");
    const size = statSync(path0).size;
    const file = openSync(path0, "r");
    const start = Buffer.byteLength(events.slice(0, 5).map(e => JSON.stringify(e) + "\n").join(""));
    const anchor = { line: { start, end: start + Buffer.byteLength(JSON.stringify(events[5])) }, incomplete: false };
    assert.deepEqual(await findCursorLine(file, size, "evt-5"), anchor);
    const failed = currentCursorScanWorker();
    assert.ok(failed);
    // A request in flight on the failing worker is rejected with its error.
    const orphan = findCursorLine(file, size, "evt-9");
    failed.emit("error", new Error("scanner crashed"));
    await assert.rejects(orphan, /scanner crashed/);
    // The next request gets a replacement; the old worker's exit arrives late.
    const retried = findCursorLine(file, size, "evt-5");
    const replacement = currentCursorScanWorker();
    assert.ok(replacement && replacement !== failed);
    failed.emit("exit", 1);
    assert.deepEqual(await retried, anchor);
    assert.equal(currentCursorScanWorker(), replacement);
    closeSync(file);
    assert.deepEqual(await getEventsTail(dir, "s-tail", { limit: 2, before: "evt-5" }), events.slice(3, 5));
  });
});

test("a transcript replaced mid-request is paged from the file that was opened", async () => {
  await withTempProject(async (dir) => {
    // Equal-size transcripts so byte offsets from one are valid in the other.
    const original = [makeEvent(1, { id: "older" }), makeEvent(2, { id: "other" }), makeEvent(3, { id: "third" })];
    const replacement = [makeEvent(1, { id: "newer" }), makeEvent(2, { id: "stale" }), makeEvent(3, { id: "third" })];
    const file = writeEvents(dir, "s-tail", original);
    assert.deepEqual(await getEventsTail(dir, "s-tail", { limit: 1, before: "third" }), [original[1]]);
    const worker = currentCursorScanWorker();
    assert.ok(worker);
    const { unlinkSync } = await import("node:fs");
    const post = worker.postMessage.bind(worker);
    // Unlink and recreate the path after the main thread opened it but
    // before the worker scans (as collision repair plus appendEvent can).
    worker.postMessage = (message: unknown) => {
      worker.postMessage = post;
      unlinkSync(file);
      writeEvents(dir, "s-tail", replacement);
      post(message);
    };
    try {
      assert.deepEqual(await readEventHistoryTail(dir, "s-tail", { limit: 1, before: "stale" }), { events: [], incomplete: false });
    } finally {
      worker.postMessage = post;
    }
    // Later requests see the replacement coherently.
    assert.deepEqual(await getEventsTail(dir, "s-tail", { limit: 1, before: "stale" }), [replacement[0]]);
  });
});
