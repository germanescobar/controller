import assert from "node:assert/strict";
import test from "node:test";
import { RealtimeVoice } from "./realtime-voice";
import { lookupController } from "./voice-data";
import { VoiceUpdates } from "./voice-updates";

test("voice reads both projects, yields to speech, announces each result once and stops the mic", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  const sent: Record<string, any>[] = [];
  let channel!: MockChannel;
  let track: { enabled: boolean; stop: () => void };
  let stopped = 0;
  const states: string[] = [];
  const awaitingInput = { id: "waiting", project: "Coliseo", title: "Migration decision",
    event: { id: "input-1", status: "agent needs your input", detail: "Choose a date", transient: true } };
  const historical = { id: "historical", project: "Coliseo", title: "Old completion", doneAt: "2026-10-01" };
  let tasks: unknown[] = [awaitingInput, historical];
  const originalPeer = Object.getOwnPropertyDescriptor(globalThis, "RTCPeerConnection");
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  class MockChannel {
    readyState = "open";
    onmessage?: (message: { data: string }) => void;
    onclose?: () => void;
    send(message: string) { sent.push(JSON.parse(message)); }
    close() { this.readyState = "closed"; }
    receive(event: object) { this.onmessage?.({ data: JSON.stringify(event) }); }
  }
  class MockPeer {
    addTrack() {}
    createDataChannel() { return channel = new MockChannel(); }
    async createOffer() { return { sdp: "v=0 mock offer" }; }
    async setLocalDescription() {}
    async setRemoteDescription() { channel.receive({ type: "session.created" }); }
    close() {}
  }
  Object.defineProperty(globalThis, "RTCPeerConnection", { configurable: true, value: MockPeer });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { mediaDevices: { async getUserMedia() {
      track = { enabled: true, stop: () => { stopped++; } };
      return { getTracks: () => [track], getAudioTracks: () => [track] };
    } } },
  });
  t.after(() => {
    if (originalPeer) Object.defineProperty(globalThis, "RTCPeerConnection", originalPeer);
    else Reflect.deleteProperty(globalThis, "RTCPeerConnection");
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else Reflect.deleteProperty(globalThis, "navigator");
  });
  let previewSkill: string | undefined;
  const confirmations: unknown[] = [];
  const coordinatorPrepares: string[] = [];
  const replies = new Map<string, object>();
  const stoppedReplies: string[] = [];
  const discarded: string[] = [];
  const previews: string[] = [];
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    switch (path) {
      case "/api/voice/key": return Response.json({ configured: true });
      case "/api/voice/updates": return Response.json(tasks);
      case "/api/voice/call": return new Response("v=0 mock answer");
      case "/api/voice/reply": {
        const { token, stop } = JSON.parse(String(init?.body));
        if (stop) stoppedReplies.push(token);
        return Response.json(replies.get(token) ?? { status: "pending" });
      }
      case "/api/voice/actions/confirm":
        confirmations.push(JSON.parse(String(init?.body)));
        return Response.json({ message: "I sent the message to the Alfa coordinator. I’ll let you know when I hear back.",
          coordinator: { project: "Alfa", token: JSON.parse(String(init?.body)).id } });
      case "/api/voice/actions/prepare": {
        const action = JSON.parse(String(init?.body));
        if (action.action === "cancel_pending") {
          discarded.push(action.pendingId);
          return Response.json({ message: "Canceled" });
        }
        if (action.action === "message_coordinator" || action.action === "consult_coordinator") {
          coordinatorPrepares.push(action.project);
          if (action.project === "Bravo") return Response.json({ error: "Bravo has no available coordinator." });
          return Response.json({ coordinatorProjectId: "a", confirmation: {
            id: "fresh-" + coordinatorPrepares.length, title: "Message the coordinator for Alfa", detail: action.message.trim(),
          } });
        }
        return Response.json({
          confirmation: { id: "approval", title: "Follow up on Draft PR", detail: "", skillName: previewSkill },
        });
      }
      case "/api/projects": return Response.json([{ id: "a", name: "Alfa" }, { id: "b", name: "Bravo" }]);
      case "/api/tasks?done=false": return Response.json([{
        id: "job", title: "Restore", projectId: "a", worktreeId: "a-main", primarySessionId: "a1",
        sessionIds: ["a1"], status: "in_review", sessions: [{ id: "a1", state: "idle" }],
      }]);
      case "/api/projects/a/sessions/a1/events?limit=32&worktreeId=a-main&includeRemoved=true":
        return Response.json([{ sessionId: "a1", type: "assistant_response",
          data: { content: [{ type: "text", text: "Restored the index." }] } }]);
      case "/api/runtimes": return Response.json({
        sessions: [{ sessionId: "b2", projectId: "b", worktreeId: "b-main", active: true }],
      });
      case "/api/projects/a/sidebar-sessions?includeRemoved=true": return Response.json({
        "a-archived": [{ id: "a0", title: "Archived agent", status: "archived", lastActiveAt: "2026-10-01" }],
        "a-main": [{ id: "a1", title: "Alfa agent", status: "idle", lastActiveAt: "2026-11-01" }],
      });
      case "/api/projects/b/sidebar-sessions?includeRemoved=true": return Response.json({
        "b-main": [{ id: "b2", title: "Bravo agent", status: "idle", lastActiveAt: "2026-11-02" }],
      });
      default: throw new Error(`Unexpected API request: ${path}`);
    }
  });

  const updates = new VoiceUpdates();
  const audio = { srcObject: null, muted: false } as HTMLAudioElement;
  const connect = async () => {
    const call = new RealtimeVoice(audio, updates, (state) => states.push(state), () => {}, ({ id }) => { previews.push(id); return true; });
    await call.start();
    await flush();
    return call;
  };
  const receive = (event: object) => channel.receive(event);
  const done = (id: string, output: unknown[] = []) =>
    receive({ type: "response.done", response: { id, status: "completed", output } });
  const created = (id: string) => receive({ type: "response.created", response: { id } });
  const buffer = (phase: string, id: string) =>
    receive({ type: `output_audio_buffer.${phase}`, response_id: id });

  const call = await connect();
  t.after(() => call.stop());
  assert.equal(states.at(-1), "listening");
  call.setMuted(true);
  assert.equal(track!.enabled, false);
  call.setMuted(false);
  assert.equal(track!.enabled, true);

  receive({ type: "input_audio_buffer.speech_started" });
  receive({ type: "input_audio_buffer.committed" });
  created("question");
  done("question", [{ type: "function_call", name: "lookup_controller", call_id: "tool", arguments: '{"kind":"sessions"}', status: "completed" },
    { type: "function_call", name: "lookup_controller", call_id: "brief", arguments: '{"kind":"brief"}', status: "completed" }]);
  await flush();
  const output = sent.find((event) => event.type === "conversation.item.create")?.item;
  const answer = JSON.parse(output.output);
  const brief = JSON.parse(sent.find(event => event.item?.call_id === "brief")?.item.output);
  assert.deepEqual(brief.items[0].sessions, [{ source: "primary", latestReply: "Restored the index." }]);
  assert.deepEqual(answer.records.map(({ project, status }: { project: string; status: string }) => [project, status]),
    [["Bravo", "running"], ["Alfa", "idle"], ["Alfa", "archived"]]);
  assert.equal(sent.at(-1)?.type, "response.create");

  created("answer");
  buffer("started", "answer");
  assert.equal(states.at(-1), "speaking");
  tasks = [awaitingInput, historical,
    { id: "finished", project: "Coliseo", title: "Search", pr: "PR #42 merged",
      event: { id: "turn", source: "primary", sessionId: "search-session", provider: "codex", detail: "Please choose a rollout date." } },
    { id: "draft", project: "Coliseo", title: "Draft PR", event: { id: "draft-turn", detail: "Opened the [draft PR](https://github.com/org/project/pull/42)." } },
    { id: "ready", project: "Coliseo", title: "Silent approval", ready: "verified-attempt" },
  ];
  t.mock.timers.tick(3000);
  await flush();
  assert.equal(sent.filter((event) => event.response?.conversation === "none").length, 0);

  tasks = [awaitingInput, historical, { id: "ready", project: "Coliseo", title: "Draft PR", doneAt: "2026-12-11" }];
  t.mock.timers.tick(3000);
  await flush();

  done("answer");
  receive({ type: "input_audio_buffer.speech_started" });
  buffer("stopped", "answer");
  t.mock.timers.tick(1200);
  assert.equal(sent.filter((event) => event.response?.conversation === "none").length, 0);
  receive({ type: "input_audio_buffer.committed" });
  created("second-answer");
  buffer("started", "second-answer");
  done("second-answer");
  buffer("stopped", "second-answer");
  t.mock.timers.tick(1200);
  const notice = sent.at(-1)?.response;
  const data = notice.input[0].content[0].text;
  assert.deepEqual(notice.tools, []);
  assert.match(notice.instructions, /one or two natural sentences.*explicit user requests/);
  assert.doesNotMatch(notice.instructions, /preserve status|Without detail|finished turn/i);
  assert.doesNotMatch(notice.instructions, /Index missing/);
  assert.match(data, /Migration decision.*agent needs your input.*Choose a date/);
  assert.doesNotMatch(data, /Old completion|github.com/);
  assert.match(data, /Search.*PR #42 merged.*primary.*choose a rollout date/);
  assert.match(data, /Draft PR.*Opened the draft PR/);
  assert.equal("status" in JSON.parse(data)[2], false);
  assert.doesNotMatch(data, /Silent approval|verified ready for review/);
  assert.doesNotMatch(data, /"status":"done"/);
  const history = () => sent.filter(event => event.item?.role === "assistant");
  const followUp = (previous: string | null, settle?: () => void) => {
    const start = sent.length;
    receive({ type: "input_audio_buffer.committed", item_id: "spoken-question", previous_item_id: previous });
    settle?.();
    const entry = sent[start];
    assert.equal(sent.length, start + 1);
    receive({ type: "conversation.item.added", item: { id: entry.item.id } });
    const answer = sent[start + 1];
    assert.equal(sent.length, start + 2);
    assert.equal(entry.type, "conversation.item.create");
    assert.equal(entry.previous_item_id, previous ?? "root");
    assert.equal(entry.item.type, "message");
    assert.equal(entry.item.role, "assistant");
    assert.equal(entry.item.content[0].type, "output_text");
    assert.equal(answer.type, "response.create");
    assert.equal(answer.response, undefined); // Default history includes the committed user audio.
    return JSON.parse(entry.item.content[0].text).taskAnnouncement;
  };
  const finishAnswer = (id: string) => {
    created(id);
    buffer("started", id);
    done(id);
    buffer("stopped", id);
  };
  const recall = async (id: string, offset = 0) => {
    receive({ type: "input_audio_buffer.committed" });
    created(id);
    done(id, [{ type: "function_call", name: "lookup_controller", call_id: id,
      arguments: JSON.stringify({ kind: "notifications", offset }), status: "completed" }]);
    await flush();
    const result = JSON.parse(sent.find(event => event.item?.call_id === id)!.item.output);
    created(id + "-answer");
    buffer("started", id + "-answer");
    done(id + "-answer");
    buffer("stopped", id + "-answer");
    return result;
  };
  const transcript = (response_id: string, transcript: string) =>
    receive({ type: "response.output_audio_transcript.done", response_id, transcript });
  created("notice");
  buffer("started", "notice");
  done("notice");
  buffer("stopped", "notice");

  const deploy = { id: "later", project: "Bravo", title: "Deploy" };
  const approval = { ...deploy, ready: "deploy-attempt" };
  await t.test("which agent finished uses the played batch even with a newer pending turn", async () => {
    updates.observe([{ ...deploy,
      event: { id: "newer", origin: "proactive", source: "coordinator", detail: "[Deploy](controller://task/123) finished. https://example.org", provider: "claude" } }]);
    receive({ type: "input_audio_buffer.speech_started" });
    receive({ type: "input_audio_buffer.speech_stopped" });
    t.mock.timers.tick(1200);
    assert.deepEqual(followUp("second-answer-item"), {
      playback: "complete", transcript: null, updates: JSON.parse(data),
    });
    finishAnswer("what-did-it-find");
    const result = await recall("which-agent");
    assert.deepEqual(result.updates, JSON.parse(data));
    assert.equal(result.updates.length, 3);
    assert.equal(result.updates[1].sessionId, "search-session");
    assert.equal(result.updates[1].provider, "codex");
    assert.equal(result.updates[2].source, undefined);
    assert.equal(result.transcript, null);
  });

  const spoken = "Choose a migration date. Choose a rollout date for Search. Opened the draft PR.";
  await t.test("repeat last notification recovers late wording by response ID", async () => {
    transcript("notice", spoken);
    transcript("which-agent-answer", "Unrelated answer");
    assert.equal((await recall("repeat")).transcript, spoken);
    assert.equal(history().length, 1);
  });

  await t.test("interrupted playback cannot replace the last notification and is retried", async () => {
    t.mock.timers.tick(1200);
    assert.match(sent.at(-1)?.response.input[0].content[0].text, /Deploy/);
    assert.match(sent.at(-1)?.response.instructions, /only the coordinator.*original wording/);
    const interruptedUpdates = JSON.parse(sent.at(-1)?.response.input[0].content[0].text);
    assert.equal(interruptedUpdates[0].detail, "Deploy finished.");
    created("interrupted");
    buffer("started", "interrupted");
    updates.observe([approval]);
    assert.deepEqual(updates.next().map(update => update.detail), ["[Deploy](controller://task/123) finished. https://example.org"]);
    transcript("interrupted", "Partial");
    done("interrupted");
    receive({ type: "input_audio_buffer.speech_started" });
    buffer("cleared", "interrupted");
    updates.observe([approval]);
    assert.equal(updates.next().length, 1);
    transcript("interrupted", "Still partial");
    assert.deepEqual(followUp("repeat-answer-item"), {
      playback: "partial", transcript: null, updates: interruptedUpdates,
    });
    finishAnswer("interruption-answer");
    assert.equal((await recall("after-interruption")).transcript, spoken);
    t.mock.timers.tick(1200);
    assert.match(sent.at(-1)?.response.input[0].content[0].text, /Deploy/);
    created("retry");
    buffer("started", "retry");
    buffer("stopped", "retry");
    receive({ type: "input_audio_buffer.speech_started" });
    const context = followUp("previous-answer", () => {
      done("retry", [{ type: "message", content: [{ type: "output_audio", transcript: "Deploy finished." }] }]);
    });
    assert.deepEqual(updates.next(), []);
    assert.equal(context.playback, "complete");
    assert.equal(context.transcript, "Deploy finished.");
    assert.equal(context.updates[0].taskId, "later");
    finishAnswer("go-ahead");
    assert.equal((await recall("retried")).transcript, "Deploy finished.");
    assert.equal((await recall("older", 1)).transcript, spoken);
  });

  const playBatch = async (id: string) => {
    tasks.push({ id, project: "Bravo", title: id, event: { id, detail: `Published ${id}.` } });
    t.mock.timers.tick(3100);
    await flush();
    t.mock.timers.tick(1200);
    assert.equal(sent.at(-1)?.response.conversation, "none");
    created(id);
    done(id);
    buffer("started", id);
    buffer("stopped", id);
    transcript(id, id);
  };

  await t.test("explicit null predecessor inserts at the start of history", async () => {
    await playBatch("batch-0");
    assert.equal(followUp(null).transcript, "batch-0");
    finishAnswer("first-answer");
  });

  for (const rejected of [false, true]) {
    await t.test(rejected ? "rejected predecessor after dialogue" : "missing predecessor after dialogue", async () => {
      const id = rejected ? "batch-2" : "batch-1";
      await playBatch(id);
      const start = sent.length;
      const afterWrite = start + (rejected ? 2 : 1);
      receive({ type: "input_audio_buffer.committed", item_id: "audio-" + id,
        ...(rejected ? { previous_item_id: "expired" } : {}) });
      if (rejected) {
        const insert = sent[start];
        assert.equal(insert.previous_item_id, "expired");
        assert.ok(insert.event_id);
        receive({ type: "error", error: { event_id: "unrelated" } });
        assert.equal(sent.length, start + 1);
        receive({ type: "error", error: { event_id: insert.event_id } });
        receive({ type: "conversation.item.added", item: { id: insert.item.id } });
      }
      assert.equal(sent.length, afterWrite);
      const append = sent.at(-1)!;
      assert.equal(append.type, "conversation.item.create");
      assert.equal("previous_item_id" in append, false);
      assert.equal(append.item.role, "assistant");
      assert.equal(append.item.content[0].type, "output_text");
      const context = JSON.parse(append.item.content[0].text);
      assert.equal(context.beforeUserItemId, "audio-" + id);
      assert.equal(context.taskAnnouncement.transcript, id);
      assert.equal(context.taskAnnouncement.updates[0].taskId, id);
      receive({ type: "conversation.item.added", item: { id: "audio-" + id } });
      assert.equal(sent.length, afterWrite);
      receive({ type: "conversation.item.added", item: { id: append.item.id } });
      receive({ type: "conversation.item.done", item: { id: append.item.id } });
      assert.equal(sent.length, afterWrite + 1);
      assert.equal(sent.at(-1)?.type, "response.create");
      assert.equal(sent.at(-1)?.response, undefined);
      finishAnswer("answer-" + id);
    });
  }

  await t.test("recall retains only five batches and ignores late transcripts for evicted responses", async () => {
    await playBatch("batch-3");
    assert.equal(followUp("batch-2-item").transcript, "batch-3");
    finishAnswer("late-transcript-answer");
    transcript("notice", "Evicted");
    assert.equal((await recall("latest")).transcript, "batch-3");
    assert.equal((await recall("oldest", 4)).transcript, "Deploy finished.");
    assert.deepEqual(await recall("evicted", 5), { updates: [], transcript: null });
  });

  channel.onclose?.();
  assert.equal(states.at(-1), "disconnected");
  assert.equal(stopped, 1);
  assert.equal(channel.readyState, "closed");
  const reconnect = await connect();
  try {
    const announcements = sent.filter((event) => event.response?.conversation === "none");
    assert.equal(announcements.length, 7);
    assert.deepEqual(await recall("empty-after-reconnect"), { updates: [], transcript: null });
    t.mock.timers.tick(1200);
    assert.equal(sent.filter((event) => event.response?.conversation === "none").length, announcements.length);

    const handoff = (project: string, id: string, message = "Investigate login") => ({
      type: "function_call", name: "prepare_controller_action", call_id: id, status: "completed",
      arguments: JSON.stringify({ action: "message_coordinator", project, message, pendingId: "unrelated" }),
    });
    for (const project of ["Alfa", "Bravo"]) {
      receive({ type: "input_audio_buffer.committed" });
      created("request");
      const calls = [handoff(project, "send"), handoff(project, "duplicate")];
      if (project === "Alfa") {
        calls.push(handoff("  aLFa ", "variant", " Investigate login  "), handoff("a", "by-id"));
      }
      done("request", calls);
      await flush();
      assert.deepEqual(confirmations, [{ id: "fresh-1" }]);
      assert.deepEqual(discarded, ["fresh-2"]);
      assert.deepEqual(previews, []);
      assert.equal(sent.at(-1)?.type, "response.create");
      assert.equal(sent.at(-1)?.response?.instructions, undefined);
      const expected = project === "Alfa" ? { message: "I sent the message to the Alfa coordinator. I’ll let you know when I hear back." }
        : { error: "Bravo has no available coordinator." };
      for (const event of sent.slice(-calls.length - 1, -1)) assert.deepEqual(JSON.parse(event.item.output), expected);
      created("ack");
      buffer("started", "ack");
      done("ack");
      buffer("stopped", "ack");
    }

    assert.deepEqual(coordinatorPrepares, ["Alfa", "a", "Bravo"]);
    // A fresh utterance may repeat the same work or ask for different work in the same project.
    receive({ type: "input_audio_buffer.committed" });
    created("more");
    done("more", [handoff("Alfa", "repeat"), handoff("Alfa", "distinct", "Check checkout"), {
      ...handoff("Alfa", "advice"),
      arguments: JSON.stringify({ action: "consult_coordinator", project: "Alfa", message: "Could we store drafts offline?" }),
    }]);
    await flush();
    created("more-ack");
    buffer("started", "more-ack");
    done("more-ack");
    buffer("stopped", "more-ack");

    for (const early of [true, false]) {
      previewSkill = early ? undefined : "review-changes";
      receive({ type: "input_audio_buffer.committed" });
      created("action");
      done("action", [{ type: "function_call", name: "prepare_controller_action", call_id: "prepare", arguments: '{"action":"done"}', status: "completed" }]);
      await flush();
      assert.match(sent.at(-1)?.response.instructions, /Confirm in the call panel/);
      if (!early) {
        created("prompt");
        assert.match(sent.at(-1)?.response.instructions, /Read back.*"review-changes"/);
        buffer("started", "prompt");
        receive({ type: "input_audio_buffer.speech_started" });
        receive({ type: "input_audio_buffer.speech_stopped" });
      } else {
        reconnect.dismissActionPrompt("approval");
      }
      assert.equal(audio.muted, true);
      if (early) {
        created("prompt");
        buffer("started", "prompt");
      }
      assert.deepEqual(sent.slice(-2), [
        { type: "response.cancel", response_id: "prompt" },
        { type: "output_audio_buffer.clear" },
      ]);
      reconnect.reportActionResult("Marked Draft PR Done.");
      const before = sent.filter(({ type }) => type === "response.create").length;
      receive({ type: "response.done", response: { id: "prompt", status: "cancelled" } });
      assert.equal(sent.filter(({ type }) => type === "response.create").length, before);
      buffer("cleared", "prompt");
      assert.equal(audio.muted, false);
      assert.equal(sent.filter(({ type }) => type === "response.create").length, before + 1);
      created("result");
      buffer("started", "result");
      done("result");
      buffer("stopped", "result");
    }
    assert.deepEqual(previews, ["approval", "approval"]);
    assert.deepEqual(confirmations, [{ id: "fresh-1" }, { id: "fresh-4" }, { id: "fresh-5" }, { id: "fresh-6" }]);
    replies.set("fresh-6", { status: "answered", text: "Use SQLite for drafts", clipped: false });
    replies.set("fresh-1", { status: "answered", text: "Login uses [OAuth](https://example.com/oauth)", clipped: false });
    replies.set("fresh-5", { status: "error", error: "Turn failed" });
    receive({ type: "input_audio_buffer.speech_started" });
    const beforeReplies = sent.length;
    t.mock.timers.tick(3100);
    await flush();
    t.mock.timers.tick(1200);
    assert.equal(sent.filter((event) => event.response?.conversation === "none").length, announcements.length);
    assert.equal(sent.length, beforeReplies);
    receive({ type: "input_audio_buffer.committed" });
    created("unrelated");
    buffer("started", "unrelated");
    done("unrelated");
    t.mock.timers.tick(1300);
    assert.equal(sent.length, beforeReplies + 1);
    buffer("stopped", "unrelated");
    t.mock.timers.tick(1150);
    const interrupted = sent.at(-1)?.response.input;
    created("interrupted");
    buffer("started", "interrupted");
    receive({ type: "input_audio_buffer.speech_started" });
    assert.equal(sent.at(-1)?.type, "output_audio_buffer.clear");
    buffer("cleared", "interrupted");
    receive({ type: "response.done", response: { id: "interrupted", status: "cancelled" } });
    receive({ type: "input_audio_buffer.committed" });
    created("follow-up");
    buffer("started", "follow-up");
    done("follow-up");
    buffer("stopped", "follow-up");
    const relays: string[] = [];
    for (const id of ["first", "second", "third"]) {
      t.mock.timers.tick(1150);
      const response = sent.at(-1)?.response;
      assert.deepEqual(response.tools, []);
      assert.equal(response.input?.length, 1, "Use only the matched result as Realtime input");
      const text = response.input[0].content[0].text;
      assert.ok(!response.instructions.includes(text));
      const data = JSON.parse(text);
      if (data.consultation) assert.match(response.instructions, /weave the advice/);
      if (data.result.status === "error") assert.match(response.instructions, /report the project and result.error/);
      relays.push(text);
      created(id);
      buffer("started", id);
      done(id);
      buffer("stopped", id);
    }
    assert.equal(relays[0], interrupted[0].content[0].text);
    assert.ok(relays.every(text => !text.includes("example.com/oauth")));
    assert.ok(relays.some(text => /Investigate login.*Login uses OAuth/.test(text)));
    assert.ok(relays.some(text => /Check checkout.*Turn failed/.test(text)));
    assert.ok(relays.some(text => /drafts offline.*"consultation":true.*Use SQLite/.test(text)));
    assert.deepEqual(stoppedReplies.sort(), ["fresh-1", "fresh-5", "fresh-6"]);

    // The coordinator posts while the acceptance is still playing. No further
    // microphone event should be needed to hear the reply.
    receive({ type: "input_audio_buffer.committed" });
    created("hello");
    done("hello", [handoff("Alfa", "hello-call", "hello")]);
    await flush();
    created("receipt");
    buffer("started", "receipt");
    done("receipt");
    const receiptLength = sent.length;
    const answer = { status: "answered", text: "Hi! What would you like to work on?", clipped: false };
    replies.set("fresh-7", answer);
    t.mock.timers.tick(3100);
    await flush();
    t.mock.timers.tick(1200);
    assert.equal(sent.length, receiptLength);
    buffer("stopped", "receipt");
    t.mock.timers.tick(1150);
    assert.equal(sent.length, receiptLength + 1);
    const relay = sent.at(-1)?.response;
    assert.deepEqual(relay.tools, []);
    assert.match(relay.instructions, /coordinator has replied.*directly/);
    assert.equal(relay.input.length, 1);
    assert.deepEqual(JSON.parse(relay.input[0].content[0].text), {
      origin: "requested", project: "Alfa", request: "hello", consultation: false, result: answer,
    });
    created("answer");
    buffer("started", "answer");
    assert.equal(relay.conversation, "auto");
    buffer("stopped", "answer");
    receive({ type: "input_audio_buffer.speech_started" });
    done("answer");
    receive({ type: "input_audio_buffer.committed" });
    finishAnswer("spoken-follow-up");
    const afterFollowUp = sent.length;
    t.mock.timers.tick(3100);
    await flush();
    t.mock.timers.tick(1200);
    assert.equal(sent.length, afterFollowUp);
    assert.equal(sent.filter(event => event.response?.conversation === "none").length, announcements.length);
  } finally {
    reconnect.stop();
  }
  const afterHangup = sent.length;
  replies.set("fresh-4", { status: "answered", text: "Late reply", clipped: false });
  await flush();
  t.mock.timers.tick(6000);
  await flush();
  assert.ok(stoppedReplies.includes("fresh-4"));
  assert.equal(sent.length, afterHangup);
  assert.equal(stopped, 2);
});


test("a brief covers active tasks across projects and closure checks are separate", async (t) => {
  const requests: string[] = [];
  let inserted = false;
  const continuations = new Map();
  const task = (title: string, overrides: object = {}) => ({
    title, id: title, projectId: "coliseo-id", latestActivityAt: "2026-12-11",
    status: "in_review", ...overrides,
  });
  t.mock.method(globalThis, "fetch", async (url: string) => {
    requests.push(url);
    if (url === "/api/projects") return Response.json([
      { id: "landing", name: "Coliseo Landing" },
      { id: "coliseo-id", name: "Coliseo" },
    ]);
    if (url === "/api/tasks?done=false") return Response.json([
      ...(inserted ? [task("New blocker", { status: "needs_attention", latestActivityAt: "2026-11-01" })] : []),
      task("Needs a decision", { status: "needs_attention", latestActivityAt: "2026-12-01", verification: { stage: "blocked", findings: "Choose a migration date" } }),
      task("Awaiting approval", { status: "needs_attention", projectId: "landing", latestActivityAt: "2026-12-02" }),
      task("Question to answer", { status: "needs_attention", latestActivityAt: "2026-12-03" }),
      task("Merged work", { pr: { state: "MERGED", number: 32 } }),
      task("Closed without merge", { pr: { state: "CLOSED", number: 33 } }),
      task("Verified", { unseen: true, verification: { stage: "approved" }, pr: { state: "OPEN", number: 34 } }),
      task("Agent still running", { status: "running", pr: { state: "MERGED", number: 35 } }),
      task("Verification underway", { verification: { stage: "review" }, pr: { state: "MERGED", number: 36 } }),
      task("Already done", { doneAt: "2026-12-11" }),
      task("Landing work", { projectId: "landing", status: "running" }),
    ]);
    throw new Error(`Unexpected request ${url}`);
  });
  const brief = await lookupController({ kind: "brief" }, continuations) as Record<string, any>;
  assert.deepEqual(brief.projects, ["Coliseo Landing", "Coliseo"]);
  assert.equal(brief.pendingCount, 9);
  assert.equal(brief.needsAttentionCount, 3);
  assert.equal(brief.inReviewCount, 4);
  assert.equal(brief.runningCount, 2);
  assert.deepEqual(brief.items.map((item: { title: string }) => item.title), ["Needs a decision", "Awaiting approval", "Verified"]);
  assert.equal(brief.items[0].detail, "Choose a migration date");
  assert.equal(brief.items[1].project, "Coliseo Landing");
  assert.equal(brief.items[2].pr, "PR #34 open");
  assert.equal(brief.remainingCount, 4);
  assert.equal(typeof brief.nextCursor, "string");
  assert.equal(brief.canClose, undefined);
  inserted = true;
  const next = await lookupController({ kind: "brief", cursor: brief.nextCursor }, continuations) as typeof brief;
  assert.deepEqual(next.items.map((item: { title: string }) => item.title), ["Question to answer", "Merged work", "Closed without merge"]);
  const review = await lookupController({ kind: "brief", status: "in_review" }, continuations) as typeof brief;
  assert.equal(review.items.length, 3);
  assert.equal(review.remainingCount, 1);
  assert.ok(review.items.every((item: { status: string }) => item.status === "in_review"));
  assert.equal(typeof review.nextCursor, "string");
  const lastReview = await lookupController({ kind: "brief", status: "in_review", cursor: review.nextCursor }, continuations) as typeof brief;
  assert.equal(lastReview.items.length, 1);
  assert.equal(lastReview.remainingCount, 0);
  assert.equal(lastReview.nextCursor, undefined);
  const fresh = await lookupController({ kind: "brief" }, continuations) as typeof brief;
  assert.equal(fresh.items[0].title, "New blocker");

  const closures = await lookupController({ kind: "closures" }) as Record<string, any>;
  assert.deepEqual(closures.canClose.top.map((record: { title: string }) => record.title), ["Merged work"]);
  assert.equal(closures.canClose.top[0].pr, "PR #32 merged");
  assert.equal(closures.checkBeforeClosing.top[0].pr, "PR #33 closed without merge");
  assert.deepEqual(requests, Array.from({ length: 6 }, () => ["/api/projects", "/api/tasks?done=false"]).flat());
});

test("voice retrieves skill and schedule records via GET and fetches contents only on request", async (t) => {
  const requests: string[] = [];
  const skill = { name: "review-changes", description: "Review a branch", scope: "unified", path: "/test/SKILL.md" };
  const body = "x".repeat(6100);
  const schedule = {
    id: "schedule-one", projectId: "alfa", enabled: true, cron: "0 9 * * 1",
    timezone: "America/Bogota", nextRunAt: "2026-12-14T14:00:00Z",
    lastRunAt: "2026-12-07T14:00:00Z", runAt: null, lastError: "private diagnostic",
    prompt: "Review the overnight jobs",
  };
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    requests.push(url);
    assert.equal(init?.method ?? "GET", "GET");
    switch (url) {
      case "/api/unified-skills": return Response.json({ skills: [skill] });
      case "/api/unified-skills/review-changes": return Response.json({ metadata: skill, body });
      case "/api/projects": return Response.json([{ id: "alfa", name: "Alfa" }, { id: "bravo", name: "Bravo" }]);
      case "/api/projects/alfa/schedules?includeDisabled=true":
        return Response.json([schedule, { ...schedule, id: "paused", enabled: false }]);
      case "/api/projects/alfa/schedules?includeDisabled=false": return Response.json([schedule]);
      case "/api/projects/bravo/schedules?includeDisabled=true": return new Response(null, { status: 500 });
      default: throw new Error(`Unexpected request ${url}`);
    }
  });
  assert.deepEqual(await lookupController({ kind: "skills", query: "branch" }), {
    scope: "Controller skill catalog", total: 1,
    records: [{ name: skill.name, description: skill.description }], nextOffset: undefined,
  });
  assert.deepEqual(requests, ["/api/unified-skills"]);
  const detail = await lookupController({ kind: "skills", query: skill.name, detail: true }) as {
    body: string; nextOffset: number;
  };
  assert.equal(detail.body, body.slice(0, 6000));
  const more = await lookupController({ kind: "skills", query: skill.name, detail: true, offset: detail.nextOffset }) as { body: string };
  assert.equal(more.body, body.slice(6000));

  const all = await lookupController({ kind: "schedules" }) as {
    records: Array<{ id: string; nextRunAt: string | null; hasLastError: boolean }>;
    unavailableProjects: string[];
  };
  assert.deepEqual(all.unavailableProjects, ["Bravo"]);
  assert.deepEqual(all.records.map(({ id, nextRunAt }) => [id, nextRunAt]), [
    ["schedule-one", schedule.nextRunAt], ["paused", null],
  ]);
  assert.equal(all.records[0].hasLastError, true);
  assert.doesNotMatch(JSON.stringify(all), /private diagnostic|"prompt":/);
  const named = await lookupController({
    kind: "schedules", project: "Alfa", query: "overnight", status: "enabled", detail: true,
  }) as { prompt: string; project: string };
  assert.equal(named.project, "Alfa");
  assert.equal(named.prompt, schedule.prompt);
  assert.equal(requests.at(-1), "/api/projects/alfa/schedules?includeDisabled=false");
  assert.match(JSON.stringify(await lookupController({ kind: "schedules", detail: true })), /specific skill or schedule/);
});

test("voice reads one resolved session and only sends bounded conversation messages", async (t) => {
  const transcriptReads: string[] = [];
  const session = { id: "session-1", title: "Migration", lastActiveAt: "2026-12-11", status: "archived" };
  const event = (id: string, type: string, data: object) => ({ id, type, data, timestamp: "2026-12-11" });
  const transcript = [
    event("earlier", "user_message", { text: "Earlier question" }),
    ...Array.from({ length: 7 }, (_, index) => event(`user-${index}`, "user_message", { text: `Question ${index}` })),
    event("tool", "tool_result", { text: "private tool output" }),
    event("answer", "assistant_response", { content: [
      { type: "reasoning", text: "private reasoning" },
      { type: "text", content: "Migration passed. " + "x".repeat(1600) },
    ] }),
  ];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    assert.equal(init?.method ?? "GET", "GET");
    switch (url) {
      case "/api/projects": return Response.json([{ id: "alfa", name: "Alfa" }, { id: "bravo", name: "Bravo" }]);
      case "/api/runtimes": return Response.json({ sessions: [] });
      case "/api/projects/alfa/sidebar-sessions?includeRemoved=true": return Response.json({ archived: [session] });
      case "/api/projects/bravo/sidebar-sessions?includeRemoved=true": return Response.json({
        main: [{ ...session, id: "session-2" }],
      });
      case "/api/projects/alfa/sessions/session-1/events?limit=48&worktreeId=archived&includeRemoved=true":
        transcriptReads.push(url);
        return Response.json(transcript);
      case "/api/projects/alfa/sessions/session-1/events?limit=48&before=user-0&worktreeId=archived&includeRemoved=true":
        transcriptReads.push(url);
        return Response.json([transcript[0]]);
      default: throw new Error(`Unexpected request ${url}`);
    }
  });
  const ambiguous = await lookupController({ kind: "transcript", query: "Migration" }) as { error: string };
  assert.match(ambiguous.error, /which session/);
  assert.equal(transcriptReads.length, 0);
  const query = { kind: "transcript", project: "Alfa", query: "Migration" };
  const page = await lookupController(query) as {
    messages: Array<{ role: string; text: string; clipped: boolean }>; nextBefore: string;
  };
  assert.equal(transcriptReads.length, 1);
  assert.equal(page.messages.length, 8);
  assert.equal(page.messages[0].text, "Question 0");
  assert.equal(page.messages.at(-1)?.role, "assistant");
  assert.equal(page.messages.at(-1)?.clipped, true);
  assert.match(page.messages.at(-1)?.text ?? "", /^Migration passed/);
  assert.doesNotMatch(JSON.stringify(page), /private (reasoning|tool output)/);
  const older = await lookupController({ ...query, before: page.nextBefore }) as typeof page;
  assert.equal(older.messages[0].text, "Earlier question");
  assert.equal(older.nextBefore, undefined);
});

test("a skill-expanded user echo is deduplicated across raw transcript pages", async (t) => {
  const event = (id: string, type: string, data: object) => ({
    id, sessionId: "target", type, data, timestamp: "2026-12-11",
  });
  let reverseOrder = false;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "/api/projects") return Response.json([{ id: "demo", name: "Demo" }]);
    if (url === "/api/runtimes") return Response.json({ sessions: [] });
    if (url === "/api/projects/demo/sidebar-sessions?includeRemoved=true") {
      return Response.json({ tree: [{ id: "target", title: "Target", lastActiveAt: "2026-12-11" }] });
    }
    if (url.includes("before=echo")) {
      if (reverseOrder) return Response.json([event("older", "user_message", { text: "Earlier question" })]);
      return Response.json([event("canonical", "user_message", { text: "[/skill: review] Check this" })]);
    }
    assert.match(url, /\/sessions\/target\/events/);
    return Response.json([
      ...(reverseOrder ? [event("older", "user_message", { text: "Earlier question" })] : []),
      event("echo", "user_message", { text: "Injected skill body\nCheck this" }),
      ...(reverseOrder ? [event("canonical", "user_message", { text: "[/skill: review] Check this" })] : []),
      ...Array.from({ length: reverseOrder ? 0 : 42 }, (_, index) => event(`tool-${index}`, "tool_result", {})),
      ...Array.from({ length: 7 }, (_, index) => event(`answer-${index}`, "assistant_response", {
        content: [{ type: "text", text: `Answer ${index}` }],
      })),
    ]);
  });
  const page = await lookupController({ kind: "transcript", query: "target" }) as {
    messages: Array<{ role: string; text: string }>; nextBefore?: string;
  };
  assert.equal(page.messages.length, 8);
  assert.deepEqual(page.messages.filter(({ role }) => role === "user").map(({ text }) => text),
    ["[/skill: review] Check this"]);
  assert.doesNotMatch(JSON.stringify(page), /Injected skill body/);
  assert.equal(page.nextBefore, undefined);

  reverseOrder = true;
  const first = await lookupController({ kind: "transcript", query: "target" }) as typeof page;
  assert.equal(first.nextBefore, "echo");
  assert.doesNotMatch(JSON.stringify(first.messages), /Injected skill body/);
  const older = await lookupController({ kind: "transcript", query: "target", before: first.nextBefore }) as typeof page;
  assert.equal(older.messages[0].text, "Earlier question");
});


test("session listings count current unmentioned matches even when activity changes their order", async (t) => {
  const sessions = Array.from({ length: 5 }, (_, index) => ({
    id: `session-${index}`, title: `Task ${index}`, status: "idle", lastActiveAt: "2026-12-11",
  }));
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "/api/projects") return Response.json([{ id: "demo", name: "Demo" }]);
    if (url === "/api/runtimes") return Response.json({ sessions: [] });
    assert.equal(url, "/api/projects/demo/sidebar-sessions?includeRemoved=true");
    return Response.json({ main: sessions });
  });
  const continuations = new Map();
  const lookup = async (query?: string, cursor?: string) =>
    await lookupController({ kind: "sessions", query, cursor }, continuations) as {
      records: Array<{ id: string }>; remainingCount: number; nextCursor?: string; error?: string;
    };
  const first = await lookup();
  assert.deepEqual(first.records.map(({ id }) => id), ["session-0", "session-1", "session-2"]);
  assert.equal(first.remainingCount, 2);
  assert.equal(typeof first.nextCursor, "string");

  sessions.push({ id: "new", title: "New session", status: "idle", lastActiveAt: "2026-12-12" });
  const last = await lookup(undefined, first.nextCursor);
  assert.deepEqual(last.records.map(({ id }) => id), ["new", "session-3", "session-4"]);
  assert.equal(last.remainingCount, 0);
  assert.equal(last.nextCursor, undefined);
  assert.match((await lookup("session-0", first.nextCursor)).error ?? "", /scope changed/);

  const singleton = await lookup("session-0");
  assert.deepEqual(singleton.records.map(({ id }) => id), ["session-0"]);
  assert.equal(singleton.remainingCount, 0);
  assert.equal(singleton.nextCursor, undefined);
});

test("Voice resolves a task status without preparing a coordinator message", async (t) => {
  const projects = [{ id: "demo", name: "Demo" }, { id: "mobile", name: "Demo Mobile" }];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    assert.equal(init?.method ?? "GET", "GET");
    if (url === "/api/projects") return Response.json(projects);
    if (url === "/api/tasks?projectId=demo") return Response.json([
      { id: "login", projectId: "demo", title: "Login fix", description: "", status: "running" },
    ]);
    throw new Error(`Unexpected request ${url}`);
  });
  const ambiguous = await lookupController({ kind: "projects", project: "Dem" });
  assert.deepEqual(ambiguous, { error: "Multiple projects match. Ask which project.", projects });
  const result = await lookupController({ kind: "tasks", project: "Demo", query: "login" }) as {
    records: { project: string; status: string }[];
  };
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].project, "Demo");
  assert.equal(result.records[0].status, "running");
});

test("brief limits evidence to the page, project, worktree and attached sessions", async (t) => {
  const requests: string[] = [];
  const task = {
    id: "task-id", title: "Migration", projectId: "demo", worktreeId: "feature", status: "needs_attention",
    primarySessionId: "primary", sessionIds: ["primary", "verify", "review", "extra"],
    sessions: ["primary", "verify", "review", "extra", "foreign"].map(id => ({
      id, state: id === "extra" ? "needs_attention" : "idle", lastActiveAt: "2026-12-01",
    })),
    verification: { stage: "blocked", evidence: "Implemented migration", verifierId: "verify", reviewerId: "review",
      findings: "Choose the maintenance window", review: { passed: false, findings: "Missing rollback" } },
    pr: { number: 12, state: "MERGED" },
  };
  const reply = (sessionId: string, text: string) => ({ sessionId, type: "assistant_response", data: { content: [{ type: "text", text }] } });
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "/api/projects") return Response.json([{ id: "demo", name: "Demo" }, { id: "other", name: "Other" }]);
    if (url === "/api/tasks?done=false&projectId=demo") return Response.json([
      task, { ...task, id: "other-task", projectId: "other", worktreeId: "foreign" },
      ...[1, 2, 3].map(i => ({ ...task, id: String(i), status: "in_review", verification: undefined,
        primarySessionId: undefined, sessionIds: [], sessions: [], ...(i === 3 ? { primarySessionId: "later", sessionIds: ["later"] } : {}) })),
    ]);
    requests.push(url);
    if (url.includes("/primary/")) return Response.json([reply("primary", "Progress"), reply("primary", "Shipped." + "x".repeat(1500) + " Tests passed."), reply("foreign", "Private")]);
    if (url.includes("/verify/")) return new Response(null, { status: 404 });
    if (url.includes("/review/")) return Response.json([reply("review", "Progress"), { sessionId: "review", type: "tool_call" }]);
    return Response.json([{ sessionId: "extra", type: "tool_approval_requested", data: { toolName: "Bash", input: "Private" } }]);
  });
  const brief = await lookupController({ kind: "brief", project: "Demo" }) as Record<string, any>;
  assert.deepEqual(requests, task.sessionIds.map(id => `/api/projects/demo/sessions/${id}/events?limit=32&worktreeId=feature&includeRemoved=true`));
  const item = brief.items[0];
  assert.equal(item.pr, "PR #12 merged");
  assert.equal(item.implementationReport, "Implemented migration");
  assert.equal(item.detail, "Choose the maintenance window");
  assert.equal(item.verificationFindings, undefined);
  assert.deepEqual(item.review, task.verification.review);
  assert.match(item.sessions[0].latestReply, /^Shipped.*clipped.*Tests passed\.$/);
  assert.ok(item.sessions[0].latestReply.length < 820);
  assert.equal(item.sessions[0].request, undefined);
  assert.deepEqual(item.sessions.slice(1), [
    { source: "verifier", unavailable: true }, { source: "reviewer", unavailable: true },
    { source: "attached agent", request: "Approve tool use for Bash" },
  ]);
  assert.doesNotMatch(JSON.stringify(brief), /Private|Progress/);
});

test("brief distinguishes a pending question from answered input and commentary", async (t) => {
  const ids = ["waiting", "answered", "progress", "running"];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "/api/projects") return Response.json([{ id: "demo", name: "Demo" }]);
    if (url.startsWith("/api/tasks?")) return Response.json([{
      id: "job", title: "Sync", status: "needs_attention", projectId: "demo", worktreeId: "tree",
      primarySessionId: "waiting", sessionIds: ids,
      sessions: ids.map(id => ({ id, state: id === "running" ? "running" : id === "progress" ? "idle" : "needs_attention" })),
    }]);
    const sessionId = url.split("/sessions/")[1].split("/")[0];
    const question = { sessionId, type: "user_input_requested", data: { questions: [{ question: "Which region?" }] } };
    if (sessionId === "waiting") return Response.json([question]);
    if (sessionId === "answered") return Response.json([question, { sessionId, type: "user_input_response" }]);
    return Response.json([{ sessionId, type: "assistant_response", data: {
      phase: "commentary", content: [{ type: "text", text: "Looking into it" }],
    } }]);
  });
  const brief = await lookupController({ kind: "brief" }) as Record<string, any>;
  assert.deepEqual(brief.items[0].sessions, [
    { source: "primary", request: "Which region?" },
    { source: "attached agent", unavailable: true },
    { source: "attached agent", unavailable: true },
    { source: "attached agent", running: true },
  ]);
});

test("Voice ignores ready receipts before, during and after a task result", () => {
  const task = { id: "count", project: "Demo", title: "Count the letters in Controller" };
  const ready = { ...task, ready: "one" };
  const reply = { ...task, event: { id: "one", origin: "proactive" as const, detail: "Controller has 10 letters." } };
  const input = { ...task, event: { id: "question", transient: true, status: "agent needs your input" } };
  const updates = new VoiceUpdates();
  updates.observe([]);
  updates.observe([ready]);
  assert.deepEqual(updates.next(), []);
  updates.observe([ready, reply, input]);
  updates.observe([input, reply, ready]);
  assert.deepEqual(updates.next().map(update => update.detail), [reply.event.detail]);
  updates.delivered(updates.next());
  assert.deepEqual(updates.next().map(update => update.id), ["count:event:question"]);
  updates.observe([reply, ready]);
  assert.deepEqual(updates.next(), []);
});
