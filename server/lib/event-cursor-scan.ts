import { Worker } from "node:worker_threads";

/*
 * Locates a `before` cursor in a session JSONL file off the main thread
 * (issue #561). A deep or stale cursor means scanning the whole transcript;
 * doing that on the server's event loop blocked every other request.
 *
 * The worker walks records backwards from `end`, validating each one with
 * the same envelope check the main thread uses. A record matches only when
 * its TOP-LEVEL `id` is the cursor, so a nested `data.id` can never shadow
 * the real event. Damaged records in the scanned suffix are reported as
 * `incomplete`, preserving the history-incomplete signal for paged reads.
 * Memory is bounded by one 64 KiB read window plus the current record.
 */

/**
 * A readable event envelope. Must stay self-contained: its source is also
 * embedded in the scanner worker.
 */
export function isEventEnvelope(event: unknown): boolean {
  const value = event as Record<string, unknown> | null;
  return typeof value?.id === "string" && value.id !== "" &&
    typeof value.sessionId === "string" && typeof value.timestamp === "string" &&
    typeof value.type === "string" && value.type !== "" &&
    !!value.data && typeof value.data === "object" && !Array.isArray(value.data);
}

const SOURCE = `
const { parentPort } = require("node:worker_threads");
const fs = require("node:fs");
const CHUNK = 64 * 1024;
const isEventEnvelope = ${isEventEnvelope.toString()};

// Returns { line, incomplete } where line is the newest record in [0, end)
// whose top-level id is before, or null when none exists. Reads through the caller's open descriptor (worker threads share the
// process fd table) so the scan and the page read see the same file even
// if the path is unlinked and recreated mid-request. The caller owns fd.
function find(fd, end, before) {
  let incomplete = false;
  const check = (bytes, start) => {
    const text = bytes.toString("utf8");
    if (!text.trim()) return null;
    let event;
    try { event = JSON.parse(text); } catch { incomplete = true; return null; }
    if (!isEventEnvelope(event)) { incomplete = true; return null; }
    return event.id === before ? { start, end: start + bytes.length } : null;
  };
  let position = end;
  let pending = Buffer.alloc(0);
  while (position > 0) {
    const size = Math.min(position, CHUNK);
    position -= size;
    const chunk = Buffer.allocUnsafe(size);
    if (fs.readSync(fd, chunk, 0, size, position) !== size) throw new Error("Short read of session history");
    const bytes = pending.length ? Buffer.concat([chunk, pending]) : chunk;
    let stop = bytes.length;
    while (stop > 0) {
      const newline = bytes.lastIndexOf(10, stop - 1);
      if (newline < 0) break;
      const line = check(bytes.subarray(newline + 1, stop), position + newline + 1);
      if (line) return { line, incomplete };
      stop = newline;
    }
    pending = bytes.subarray(0, stop);
  }
  return { line: check(pending, 0), incomplete };
}

parentPort.on("message", ({ id, fd, end, before }) => {
  try {
    parentPort.postMessage({ id, result: find(fd, end, before) });
  } catch (error) {
    parentPort.postMessage({ id, error: String(error && error.message || error), code: error && error.code });
  }
});
`;

export interface CursorLine { start: number; end: number }
export interface CursorScan { line: CursorLine | null; incomplete: boolean }

type Pending = { resolve: (scan: CursorScan) => void; reject: (error: Error) => void };
type Scanner = { worker: Worker; pending: Map<number, Pending> };

let current: Scanner | undefined;
let nextId = 0;

function scanner(): Scanner {
  if (current) return current;
  // Requests belong to the worker they were sent to, so a failed worker's
  // late `exit` cannot reject requests already sent to its replacement.
  const owned: Scanner = { worker: new Worker(SOURCE, { eval: true }), pending: new Map() };
  const { worker, pending } = owned;
  const fail = (error: Error) => {
    if (current === owned) current = undefined;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
    worker.unref();
    void worker.terminate().catch(() => {});
  };
  worker.on("message", (message: { id: number; result?: CursorScan; error?: string; code?: string }) => {
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (!pending.size) worker.unref();
    if (message.error === undefined) request.resolve(message.result!);
    else request.reject(Object.assign(new Error(message.error), { code: message.code }));
  });
  worker.on("error", fail);
  worker.on("exit", (code) => fail(new Error(`Session history scanner exited with code ${code}`)));
  worker.unref();
  current = owned;
  return owned;
}

/** Test hook: the worker serving new scans, if one is running. */
export function currentCursorScanWorker(): Worker | undefined {
  return current?.worker;
}

/**
 * Byte range of the newest valid event in `[0, end)` whose top-level id is
 * `before` (null when none exists), plus whether any record scanned to find
 * it was damaged. `end` must be a line boundary. `fd` is an open descriptor
 * that the caller must keep open until the returned promise settles.
 */
export function findCursorLine(fd: number, end: number, before: string): Promise<CursorScan> {
  const { worker, pending } = scanner();
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    // Keep the process alive only while a scan is outstanding.
    worker.ref();
    worker.postMessage({ id, fd, end, before });
  });
}
