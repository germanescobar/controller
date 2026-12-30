import test from "node:test";
import assert from "node:assert/strict";
import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import type { AgentEvent, AgentSkill } from "../../api.ts";
import { saveComposerDraft, type ComposerDraft } from "../../lib/composer-draft.ts";
import { useComposerState } from "../../lib/useComposerState.ts";
import { useSerialPolling } from "../../lib/useSerialPolling.ts";
import { useTranscriptPaging } from "../../lib/useTranscriptPaging.ts";

/* A DOM whose interval timers and animation frames the test advances by hand. */
async function withDom(run: (env: {
  root: Root;
  tick: () => Promise<void>;
  timers: () => number;
  frame: () => void;
}) => Promise<void>) {
  const window = new Window({ url: "http://localhost" });
  const intervals = new Map<number, () => void>();
  let nextTimer = 1;
  let frames: (() => void)[] = [];
  Object.assign(window, {
    setInterval: (callback: () => void) => {
      const id = nextTimer++;
      intervals.set(id, callback);
      return id;
    },
    clearInterval: (id: number) => intervals.delete(id),
  });
  Object.assign(globalThis, {
    window,
    document: window.document,
    localStorage: window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: (callback: () => void) => frames.push(callback),
  });
  const root = createRoot(window.document.createElement("div") as unknown as HTMLDivElement);
  try {
    await run({
      root,
      tick: () => act(async () => {
        for (const callback of [...intervals.values()]) callback();
        await Promise.resolve();
      }),
      timers: () => intervals.size,
      frame: () => {
        const pending = frames;
        frames = [];
        for (const callback of pending) callback();
      },
    });
  } finally {
    await act(async () => root.unmount());
    await window.happyDOM.close();
  }
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const flush = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });

test("serial polling never overlaps ticks and runs the latest poll", async () => {
  await withDom(async ({ root, tick, timers }) => {
    const calls: string[] = [];
    let gate = deferred();
    function Poller({ label }: { label: string }) {
      useSerialPolling(async () => {
        calls.push(label);
        await gate.promise;
      }, { enabled: true, intervalMs: 1000, immediate: true }, []);
      return null;
    }
    await act(async () => root.render(<Poller label="first" />));
    assert.deepEqual(calls, ["first"], "an immediate poll runs on mount");
    await tick();
    await tick();
    assert.deepEqual(calls, ["first"], "ticks are skipped while a poll is in flight");

    gate.resolve();
    await flush();
    gate = deferred();
    // A re-render with a new closure does not restart the cycle.
    await act(async () => root.render(<Poller label="second" />));
    assert.equal(timers(), 1);
    await tick();
    assert.deepEqual(calls, ["first", "second"]);
    gate.resolve();
    await flush();
  });
});

test("serial polling stops when disabled and marks superseded polls stale", async () => {
  await withDom(async ({ root, tick, timers }) => {
    const gate = deferred();
    const applied: string[] = [];
    function Poller({ enabled, target }: { enabled: boolean; target: string }) {
      useSerialPolling(async (isCurrent) => {
        await gate.promise;
        if (isCurrent()) applied.push(target);
      }, { enabled, intervalMs: 1000 }, [target]);
      return null;
    }
    await act(async () => root.render(<Poller enabled={false} target="a" />));
    assert.equal(timers(), 0, "a disabled poller schedules nothing");

    await act(async () => root.render(<Poller enabled target="a" />));
    assert.equal(timers(), 1);
    await tick();
    // The target changes while the poll for "a" is awaiting its response.
    await act(async () => root.render(<Poller enabled target="b" />));
    assert.equal(timers(), 1, "the old interval is cleared on restart");
    gate.resolve();
    await flush();
    assert.deepEqual(applied, [], "a superseded poll must not apply its result");

    await tick();
    await flush();
    assert.deepEqual(applied, ["b"]);
    await act(async () => root.render(<Poller enabled={false} target="b" />));
    assert.equal(timers(), 0);
  });
});

function event(id: string, text = id): AgentEvent {
  return {
    id,
    sessionId: "s",
    timestamp: `2026-01-01T00:00:${id.padStart(2, "0")}.000Z`,
    type: "assistant_response",
    data: { content: [{ type: "text", text }] },
  } as AgentEvent;
}

interface PagingHarness {
  events: AgentEvent[];
  paging: ReturnType<typeof useTranscriptPaging>;
  container: { scrollHeight: number; clientHeight: number; scrollTop: number };
}

function renderPaging(
  root: Root,
  props: { sessionId: string; initial: AgentEvent[]; fetchOlder: (sessionId: string, before: string) => Promise<AgentEvent[]>; overflow?: (count: number) => boolean },
) {
  const harness = {} as PagingHarness;
  function Transcript() {
    const [events, setEvents] = useState(props.initial);
    const container = useRef({ scrollHeight: 0, clientHeight: 500, scrollTop: 0 });
    // Each event is 100px tall unless the test decides whether the list overflows.
    container.current.scrollHeight = props.overflow
      ? (props.overflow(events.length) ? 600 : 400)
      : events.length * 100;
    const paging = useTranscriptPaging({
      sessionId: props.sessionId,
      events,
      initialLoading: false,
      scrollContainerRef: container as unknown as React.RefObject<HTMLElement>,
      fetchOlder: props.fetchOlder,
      commit: (_sessionId, update) => setEvents(update),
      maxAutoloadPages: 3,
    });
    Object.assign(harness, { events, paging, container: container.current });
    return null;
  }
  return { harness, element: <Transcript /> };
}

test("transcript paging prepends older pages at the top and latches at the start", async () => {
  await withDom(async ({ root, frame }) => {
    const requests: string[] = [];
    const pages: Record<string, AgentEvent[]> = {
      "5": [event("3"), event("4")],
      "3": [],
    };
    const { harness, element } = renderPaging(root, {
      sessionId: "s",
      initial: [event("5"), event("6"), event("7"), event("8"), event("9"), event("10")],
      fetchOlder: async (_sessionId, before) => {
        requests.push(before);
        return pages[before];
      },
    });
    await act(async () => root.render(element));
    assert.deepEqual(requests, [], "an overflowing tail does not autoload");

    harness.container.scrollTop = 10;
    await act(async () => harness.paging.loadIfAtTop(harness.container as unknown as HTMLElement));
    await flush();
    assert.deepEqual(harness.events.map((e) => e.id), ["3", "4", "5", "6", "7", "8", "9", "10"]);
    // The reader stays on the same content after the prepend.
    frame();
    assert.equal(harness.container.scrollTop, 210);

    harness.container.scrollTop = 0;
    await act(async () => harness.paging.loadIfAtTop(harness.container as unknown as HTMLElement));
    await flush();
    assert.equal(harness.paging.reachedTranscriptStart, true);
    await act(async () => harness.paging.loadIfAtTop(harness.container as unknown as HTMLElement));
    await flush();
    assert.deepEqual(requests, ["5", "3"], "no fetch once the start is reached");

    await act(async () => harness.paging.resetPaging());
    assert.equal(harness.paging.reachedTranscriptStart, false);
  });
});

test("overlapping requests for an older announcement page prepend it once", async () => {
  await withDom(async ({ root }) => {
    const gate = deferred<AgentEvent[]>();
    const { element, harness } = renderPaging(root, {
      sessionId: "s",
      initial: [event("head")],
      fetchOlder: () => gate.promise,
      overflow: () => true,
    });
    await act(async () => root.render(element));
    await act(async () => {
      const first = harness.paging.loadEarlierOnePage();
      const second = harness.paging.loadEarlierOnePage();
      gate.resolve(["a", "b", "c"].map(id => ({ ...event(id), type: "voice_playback" })));
      await Promise.all([first, second]);
    });
    assert.deepEqual(harness.events.map(row => row.id), ["a", "b", "c", "head"]);
  });
});

test("one autoload chain stops at the page cap", async () => {
  await withDom(async ({ root }) => {
    const requests: string[] = [];
    const gates: ReturnType<typeof deferred<AgentEvent[]>>[] = [];
    const { element } = renderPaging(root, {
      sessionId: "s",
      initial: [event("60")],
      fetchOlder: (_sessionId, before) => {
        requests.push(before);
        const gate = deferred<AgentEvent[]>();
        gates.push(gate);
        return gate.promise;
      },
      overflow: () => false,
    });
    await act(async () => root.render(element));
    // Resolve each page with a fresh older event; renders between pages do
    // not start a second chain while the first is in flight.
    for (let id = 49; id >= 47; id -= 1) {
      gates.at(-1)!.resolve([event(String(id))]);
      await flush();
    }
    assert.equal(requests.length, 4, "the cap (3) ends the first chain; the next render starts another");
    gates.at(-1)!.resolve([]);
    await flush();
    await flush();
    assert.equal(requests.length, 4, "an empty page latches the transcript start");
  });
});

test("transcript paging discards a page that resolves after a session switch", async () => {
  await withDom(async ({ root }) => {
    const response = deferred<AgentEvent[]>();
    let harness!: PagingHarness;
    function Transcript({ sessionId }: { sessionId: string }) {
      const [events, setEvents] = useState([event("5"), event("6"), event("7"), event("8"), event("9"), event("10")]);
      const container = useRef({ scrollHeight: events.length * 100, clientHeight: 500, scrollTop: 0 });
      const paging = useTranscriptPaging({
        sessionId,
        events,
        initialLoading: false,
        scrollContainerRef: container as unknown as React.RefObject<HTMLElement>,
        fetchOlder: () => response.promise,
        commit: (_id, update) => setEvents(update),
      });
      harness = { events, paging, container: container.current };
      return null;
    }
    await act(async () => root.render(<Transcript sessionId="a" />));
    await act(async () => harness.paging.loadIfAtTop(harness.container as unknown as HTMLElement));
    assert.equal(harness.paging.loadingEarlier, true);
    await act(async () => root.render(<Transcript sessionId="b" />));
    response.resolve([event("1")]);
    await flush();
    assert.deepEqual(harness.events.map((e) => e.id), ["5", "6", "7", "8", "9", "10"]);
  });
});

const skill = (name: string) => ({ name, description: name, path: `/skills/${name}`, scope: "user" }) as AgentSkill;

test("composer state reloads the stored draft when the view changes", async () => {
  await withDom(async ({ root }) => {
    saveComposerDraft("composerDraft:b", { text: "draft for b", skills: [skill("review")], provider: "codex" });
    const viewChanges: ComposerDraft[] = [];
    let composer!: ReturnType<typeof useComposerState<{ id: string }>>;
    function Composer({ draftKey }: { draftKey: string }) {
      composer = useComposerState<{ id: string }>(draftKey, { text: "draft for a", skills: [] }, (draft) => {
        viewChanges.push(draft);
      });
      return null;
    }
    await act(async () => root.render(<Composer draftKey="composerDraft:a" />));
    assert.equal(composer.message, "draft for a");
    assert.equal(composer.hasComposerContent, true);
    assert.equal(composer.hasComposerContext, false);

    await act(async () => composer.setActiveMentions([{ path: "src/a.ts", type: "file" }]));
    await act(async () => root.render(<Composer draftKey="composerDraft:b" />));
    assert.equal(composer.message, "draft for b");
    assert.deepEqual(composer.activeSkills.map((entry) => entry.name), ["review"]);
    assert.equal(composer.hasComposerContext, true);
    assert.equal(viewChanges.length, 1);
    assert.equal(viewChanges[0].provider, "codex");
    // Chips other than skills are not part of the stored draft and carry over.
    assert.deepEqual(composer.activeMentions, [{ path: "src/a.ts", type: "file" }]);

    await act(async () => composer.setMessage(""));
    await act(async () => composer.setActiveSkills([]));
    assert.equal(composer.hasComposerContent, false);
    await act(async () => composer.setComposerAttachments([{ id: "file-1" }]));
    assert.equal(composer.hasComposerContent, true, "an attachment alone is sendable");
  });
});

test("changing composer context starts a new submission", async () => {
  await withDom(async ({ root }) => {
    let composer!: ReturnType<typeof useComposerState<{ id: string }>>;
    function Composer() {
      composer = useComposerState<{ id: string }>("composerDraft:ctx", { text: "send", skills: [] }, () => {});
      return null;
    }
    await act(async () => root.render(<Composer />));
    let sequence = 0;
    const begin = () => {
      let id: string | undefined;
      act(() => { id = composer.beginSubmission(composer.message, () => String(++sequence)).id; });
      return id;
    };
    const first = begin();
    assert.equal(begin(), first, "a retry with the same context reuses its id");
    await act(async () => composer.setActiveSelections([{ path: "a.ts", ranges: [{ start: 1, end: 2 }], preview: "x" }]));
    assert.notEqual(begin(), first, "new context is a new message");
  });
});
