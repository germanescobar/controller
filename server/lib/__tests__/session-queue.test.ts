import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  enqueue,
  beginQueuedDispatch,
  listQueue,
  removeFromQueue,
  resolveQueuedMessage,
  dequeueFirst,
  clearQueue,
  clearQueuePause,
  getQueuePause,
  pauseQueue,
  withSessionQueueTransaction,
  type QueuedMessageInput,
} from "../session-queue.js";
import { sessionQueueFile } from "../paths.js";

function withTempHome(run: () => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "session-queue-"));
  const original = process.env.CONTROLLER_HOME;
  process.env.CONTROLLER_HOME = dir;
  return run().finally(() => {
    if (original === undefined) delete process.env.CONTROLLER_HOME;
    else process.env.CONTROLLER_HOME = original;
    rmSync(dir, { recursive: true, force: true });
  });
}

function input(text: string): QueuedMessageInput {
  return {
    text,
    visibleText: text,
    provider: "claude",
    model: "claude/test",
    mode: "default",
    attachmentIds: [],
  };
}

test("listQueue returns an empty array for an unknown session", async () => {
  await withTempHome(async () => {
    assert.deepEqual(await listQueue("missing"), []);
  });
});

test("enqueue appends in order and assigns id + createdAt", async () => {
  await withTempHome(async () => {
    const first = await enqueue("s1", input("one"));
    const second = await enqueue("s1", input("two"));

    assert.ok(first.id);
    assert.ok(first.createdAt);
    assert.notEqual(first.id, second.id);

    const queue = await listQueue("s1");
    assert.deepEqual(
      queue.map((m) => m.text),
      ["one", "two"]
    );
  });
});

test("dequeueFirst removes and returns the head, then null when empty", async () => {
  await withTempHome(async () => {
    await enqueue("s1", input("one"));
    await enqueue("s1", input("two"));

    const first = await dequeueFirst("s1");
    assert.equal(first?.text, "one");
    assert.deepEqual((await listQueue("s1")).map((m) => m.text), ["two"]);

    const second = await dequeueFirst("s1");
    assert.equal(second?.text, "two");
    assert.equal(await dequeueFirst("s1"), null);
  });
});

test("a pending wake does not block later ready messages", async () => {
  await withTempHome(async () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    const wake = await enqueue("s1", { ...input("wake"), origin: "wake", runAt: future });
    await enqueue("s1", { ...input("sent"), origin: "send" });
    await enqueue("s1", input("typed"));

    assert.equal((await dequeueFirst("s1"))?.text, "sent");
    assert.equal((await dequeueFirst("s1"))?.text, "typed");
    assert.equal(await dequeueFirst("s1"), null);
    assert.deepEqual((await listQueue("s1")).map((item) => item.id), [wake.id]);
  });
});

test("a durable pause blocks dequeue until an explicit clear", async () => {
  await withTempHome(async () => {
    await enqueue("s1", input("queued"));
    await pauseQueue("s1", "cancelled");
    assert.equal(await getQueuePause("s1"), "cancelled");
    assert.equal(await dequeueFirst("s1"), null);
    assert.equal((await listQueue("s1")).length, 1);
    await clearQueuePause("s1");
    assert.equal(await getQueuePause("s1"), null);
    assert.equal((await dequeueFirst("s1"))?.text, "queued");
  });
});

test("removeFromQueue removes by id and reports whether it matched", async () => {
  await withTempHome(async () => {
    const a = await enqueue("s1", input("a"));
    await enqueue("s1", input("b"));

    assert.equal(await removeFromQueue("s1", a.id), true);
    assert.deepEqual((await listQueue("s1")).map((m) => m.text), ["b"]);
    assert.equal(await removeFromQueue("s1", "nope"), false);
  });
});

test("resolveQueuedMessage blocks dequeue until promoted ownership is settled", async () => {
  await withTempHome(async () => {
    const promoted = await enqueue("s1", input("promoted"));
    await enqueue("s1", input("next"));

    let releaseResolver: (() => void) | undefined;
    const resolverEntered = new Promise<void>((resolve) => {
      releaseResolver = resolve;
    });
    let allowResolution: (() => void) | undefined;
    const resolutionAllowed = new Promise<void>((resolve) => {
      allowResolution = resolve;
    });

    const resolution = resolveQueuedMessage("s1", promoted.id, async () => {
      releaseResolver?.();
      await resolutionAllowed;
      return { result: "steered" as const, remove: true };
    });
    await resolverEntered;

    let dequeueSettled = false;
    const dequeue = dequeueFirst("s1").finally(() => {
      dequeueSettled = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(dequeueSettled, false, "dequeue must wait for steer ownership");

    allowResolution?.();
    assert.equal((await resolution).removed, true);
    assert.equal((await dequeue)?.text, "next");
    assert.deepEqual(await listQueue("s1"), []);
  });
});

test("queues are isolated per session", async () => {
  await withTempHome(async () => {
    await enqueue("s1", input("s1-msg"));
    await enqueue("s2", input("s2-msg"));

    assert.deepEqual((await listQueue("s1")).map((m) => m.text), ["s1-msg"]);
    assert.deepEqual((await listQueue("s2")).map((m) => m.text), ["s2-msg"]);
  });
});

test("clearQueue deletes the session's queue file", async () => {
  await withTempHome(async () => {
    await enqueue("s1", input("one"));
    assert.ok(existsSync(sessionQueueFile("s1")));

    await clearQueue("s1");
    assert.equal(existsSync(sessionQueueFile("s1")), false);
    assert.deepEqual(await listQueue("s1"), []);
  });
});

test("concurrent enqueues are serialized without dropping writes", async () => {
  await withTempHome(async () => {
    await Promise.all(
      Array.from({ length: 10 }, (_, i) => enqueue("s1", input(`m${i}`)))
    );
    const queue = await listQueue("s1");
    assert.equal(queue.length, 10);
    assert.equal(new Set(queue.map((m) => m.text)).size, 10);
  });
});

test("lifecycle transactions serialize concurrent enqueues", async () => {
  await withTempHome(async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });

    const transaction = withSessionQueueTransaction("s1", async (queue) => {
      entered();
      await held;
      await queue.clear();
    });
    await started;
    let enqueued = false;
    const pending = enqueue("s1", input("after archive")).then(() => {
      enqueued = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(enqueued, false);
    release();
    await Promise.all([transaction, pending]);
    assert.equal(enqueued, true);
  });
});


test("user messages run before ready automation, preserving FIFO within each group", async () => {
  await withTempHome(async () => {
    await enqueue("s1", { ...input("monitor"), origin: "monitor" });
    await enqueue("s1", { ...input("wake"), origin: "wake", runAt: new Date(0).toISOString() });
    await enqueue("s1", { ...input("first user"), origin: "user" });
    await enqueue("s1", input("legacy user"));
    await enqueue("s1", { ...input("sent"), origin: "send" });
    const texts: string[] = [];
    for (let next = await dequeueFirst("s1"); next; next = await dequeueFirst("s1")) {
      texts.push(next.text);
    }
    assert.deepEqual(texts, ["first user", "legacy user", "sent", "monitor", "wake"]);
  });
});

test("legacy autonomous entries remain inert when a user message arrives", async () => {
  await withTempHome(async () => {
    await enqueue("s1", { ...input("goal"), origin: "goal" });
    await enqueue("s1", { ...input("immediate wake"), origin: "wake" });
    await enqueue("s1", { ...input("user"), origin: "user" });
    assert.equal((await dequeueFirst("s1"))?.text, "user");
    assert.equal(await dequeueFirst("s1"), null);
    assert.equal((await listQueue("s1")).length, 2);
  });
});

test("coordinator receipts survive provider handoff and are scoped to a session and submission", async () => {
  await withTempHome(async () => {
    const seen = (session: string, id: string) =>
      withSessionQueueTransaction(session, (queue) => queue.hasSubmission(id));
    const message = await enqueue("s1", { ...input("again"), provider: "codex", submissionId: "first" });
    assert.equal(await seen("s1", "first"), true);
    await dequeueFirst("s1", { claim: true });
    await removeFromQueue("s1", message.id, { acknowledge: true });
    assert.equal(await seen("s1", "first"), true);
    assert.equal(await seen("s2", "first"), false);
    assert.equal(await seen("s1", "second"), false);
    await enqueue("s1", { ...input("again"), submissionId: "second" });
    assert.equal((await dequeueFirst("s1"))?.submissionId, "second");
    assert.equal(await seen("s1", "second"), true);
    await clearQueue("s1");
    assert.equal(await seen("s1", "first"), false);
  });
});

test("a claimed turn cannot be steered, deleted or handed off a second time", async () => {
  await withTempHome(async () => {
    const message = await enqueue("s1", input("once"));
    await dequeueFirst("s1", { claim: true });
    assert.equal(await removeFromQueue("s1", message.id), false);
    assert.equal((await resolveQueuedMessage("s1", message.id, async () => {
      assert.fail("steer must not run");
    })).message, null);
    await beginQueuedDispatch("s1", message.id);
    await assert.rejects(beginQueuedDispatch("s1", message.id), /lost its selection/);
    assert.equal((await dequeueFirst("s1", { claim: true }))?.claim, "dispatching");
    assert.equal(await removeFromQueue("s1", message.id, { acknowledge: true }), true);
    assert.deepEqual(await listQueue("s1"), []);
  });
});
