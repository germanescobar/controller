import { Worker } from "node:worker_threads";

/*
 * Locates a `before` cursor in a session JSONL file off the main thread
 * (issue #561). A deep or stale cursor means scanning the whole transcript;
 * doing that on the server's event loop blocked every other request.
 *
 * The worker only parses lines whose bytes contain the JSON-encoded id, and
 * a candidate is accepted only when the parsed record's TOP-LEVEL `id` is
 * the cursor, so a nested `data.id` (or text quoting the id) can never
 * shadow the real event. Memory is bounded by one read window plus the
 * candidate line being verified.
 *
 * Ids are matched in the canonical `JSON.stringify` encoding, which is how
 * `appendEvent` writes them.
 */
const SOURCE = String.raw`
const { parentPort } = require("node:worker_threads");
const fs = require("node:fs");
const CHUNK = 64 * 1024;

function readAt(fd, pos, len) {
  const buf = Buffer.allocUnsafe(len);
  const n = fs.readSync(fd, buf, 0, len, pos);
  return n === len ? buf : buf.subarray(0, n);
}

function lineStart(fd, at) {
  let pos = at;
  while (pos > 0) {
    const from = Math.max(0, pos - CHUNK);
    const nl = readAt(fd, from, pos - from).lastIndexOf(10);
    if (nl >= 0) return from + nl + 1;
    pos = from;
  }
  return 0;
}

function lineEnd(fd, at, end) {
  let pos = at;
  while (pos < end) {
    const buf = readAt(fd, pos, Math.min(CHUNK, end - pos));
    if (!buf.length) return pos;
    const nl = buf.indexOf(10);
    if (nl >= 0) return pos + nl;
    pos += buf.length;
  }
  return end;
}

function topLevelId(fd, start, end) {
  try {
    const value = JSON.parse(readAt(fd, start, end - start).toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value.id : undefined;
  } catch {
    return undefined;
  }
}

function find(file, end, before) {
  const needle = Buffer.from(JSON.stringify(before), "utf8");
  const windowSize = Math.max(CHUNK, needle.length * 2);
  const fd = fs.openSync(file, "r");
  try {
    let hi = end;
    while (hi >= needle.length) {
      const lo = Math.max(0, hi - windowSize);
      const buf = readAt(fd, lo, hi - lo);
      if (buf.length !== hi - lo) throw new Error("Short read of session history");
      const match = buf.lastIndexOf(needle, buf.length - needle.length);
      if (match >= 0) {
        const at = lo + match;
        const start = lineStart(fd, at);
        const stop = lineEnd(fd, at, end);
        if (topLevelId(fd, start, stop) === before) return { start, end: stop };
        hi = start;
        continue;
      }
      if (lo === 0) break;
      // Overlap so an id straddling the window edge is still found.
      hi = lo + needle.length - 1;
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

parentPort.on("message", ({ id, file, end, before }) => {
  try {
    parentPort.postMessage({ id, result: find(file, end, before) });
  } catch (error) {
    parentPort.postMessage({ id, error: String(error && error.message || error), code: error && error.code });
  }
});
`;

export interface CursorLine { start: number; end: number }

type Pending = { resolve: (line: CursorLine | null) => void; reject: (error: Error) => void };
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
  worker.on("message", (message: { id: number; result?: CursorLine | null; error?: string; code?: string }) => {
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (!pending.size) worker.unref();
    if (message.error === undefined) request.resolve(message.result ?? null);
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
 * Byte range of the newest line in `[0, end)` whose top-level id is
 * `before`, or null when no such line exists. `end` must be a line boundary.
 */
export function findCursorLine(file: string, end: number, before: string): Promise<CursorLine | null> {
  const { worker, pending } = scanner();
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    // Keep the process alive only while a scan is outstanding.
    worker.ref();
    worker.postMessage({ id, file, end, before });
  });
}
