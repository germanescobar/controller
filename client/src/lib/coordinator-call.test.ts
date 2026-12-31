import assert from "node:assert/strict";
import test from "node:test";
import { CoordinatorCall } from "./coordinator-call";
import { RealtimeVoice } from "./realtime-voice";
import { VoiceUpdates } from "./voice-updates";

test("a pinned call orders final speech and playback across retry, interruption and reconnect", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  const direct = new CoordinatorCall({
    projectId: "one", project: "Original", sessionId: "pinned",
    settings: { provider: "codex", model: "chosen", reasoningEffort: "high" },
  });
  const updates = new VoiceUpdates();
  const sends: any[] = [];
  const writes: any[] = [];
  let channel: Channel;
  let ready = false;
  let finishing = false;
  let attempt = 0;
  class Channel {
    readyState = "open";
    onmessage?: (msg: { data: string }) => void;
    send(data: string) { sends.push(JSON.parse(data)); }
    close() {}
    emit(type: string, fields = {}) { this.onmessage?.({ data: JSON.stringify({ type, ...fields }) }); }
  }
  const track = { enabled: true, stop() {} };
  let push!: (data: Int16Array | null) => void;
  class Peer {
    addTransceiver(kind: string, options: object) {
      assert.equal(kind, "audio");
      assert.deepEqual(options, { direction: "recvonly" });
    }
    createDataChannel() { return channel = new Channel(); }
    async createOffer() { return { sdp: "v=0" }; }
    async setLocalDescription() {}
    async setRemoteDescription() { channel.emit("session.created"); }
    close() {}
  }
  for (const [key, value] of Object.entries({
    RTCPeerConnection: Peer,
    navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) } },
    AudioContext: class {
      audioWorklet = { async addModule() {} };
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      async resume() {}
      async close() {}
    },
    AudioWorkletNode: class {
      port = { close() {}, postMessage() {}, onmessage: (_event: object) => {} };
      constructor() { push = data => this.port.onmessage({ data }); }
    },
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    switch (url) {
      case "/api/voice/key": return Response.json({ configured: true });
      case "/api/voice/call":
        assert.equal(body.coordinator, true);
        return new Response("answer");
      case "/api/voice/updates": return Response.json([]);
      case "/api/projects/one/sessions/pinned/queue":
        writes.push(body);
        if (++attempt === 1) throw new Error("receipt lost");
        return Response.json({ token: body.text });
      case "/api/projects/one/sessions/pinned/playback":
        writes.push(body);
        return new Response(null, { status: 204 });
      case "/api/voice/reply":
        return Response.json(ready || body.token === "second"
          ? { status: "answered", text: body.token + " full [answer](https://github.com/org/project/pull/42) controller://project/one/session/pinned", clipped: false }
          : { status: "pending", running: !finishing && attempt > 2, finishing });
      default: throw new Error(url);
    }
  });
  const speaker = { muted: false } as HTMLAudioElement;
  async function connect() {
    const voice = new RealtimeVoice(speaker, updates, () => {}, () => {},
      undefined, undefined, undefined, direct);
    await voice.start();
    await flush();
    return voice;
  }
  const commit = (item_id: string) => channel.emit("input_audio_buffer.committed", { item_id });
  const final = (item_id: string, transcript: string) =>
    channel.emit("conversation.item.input_audio_transcription.completed", { item_id, transcript });
  function play(id: string) {
    channel.emit("response.created", { response: { id } });
    channel.emit("output_audio_buffer.started", { response_id: id });
    channel.emit("response.done", { response: { id, status: "completed" } });
    channel.emit("output_audio_buffer.stopped", { response_id: id });
  }
  const first = await connect();
  const audio = new Int16Array(2400).fill(1000);
  const record = (voice: RealtimeVoice) => {
    voice.startTalking();
    assert.equal(track.enabled, true);
    push(audio);
    voice.finishTalking();
    assert.equal(track.enabled, false);
    push(null);
  };
  assert.equal(track.enabled, false);
  commit("stray");
  final("stray", "False transcription");
  first.startTalking();
  push(new Int16Array(4800));
  first.finishTalking();
  push(null);
  assert.equal(sends.at(-1).type, "input_audio_buffer.clear");
  first.startTalking();
  push(audio);
  first.cancelTalking();
  push(null);
  assert.equal(track.enabled, false);
  record(first);
  first.cancelTalking();
  record(first);
  commit("canceled");
  final("canceled", "Late words");
  channel!.emit("conversation.item.input_audio_transcription.failed", { item_id: "canceled" });
  commit("empty");
  final("empty", "   ");
  sends.length = 0;
  first.startTalking();
  push(audio);
  for (let pause = 0; pause < 3; pause++) {
    push(new Int16Array(2400));
    t.mock.timers.tick(1200);
    push(audio);
  }
  assert.ok(sends.every(event => event.type === "input_audio_buffer.append"));
  first.finishTalking();
  first.finishTalking();
  assert.equal(track.enabled, false);
  push(audio.slice(0, 500));
  assert.equal(sends.at(-1).type, "input_audio_buffer.append");
  push(null);
  assert.equal(sends.filter(event => event.type === "input_audio_buffer.commit").length, 1);
  commit("a");
  await flush();
  assert.equal(writes.length, 0);
  final("a", "first");
  final("a", "first");
  await flush();
  assert.deepEqual(writes.map(row => row.text), ["first", "first"]);
  assert.equal(direct.status, "Queued");
  record(first);
  commit("b");
  final("b", "second");
  await flush();
  assert.deepEqual(writes.map(row => row.text), ["first", "first", "second"]);
  assert.deepEqual(writes[0], writes[1]);
  assert.equal(writes[0].reasoningEffort, "high");
  assert.equal(writes[0].origin, "user");

  t.mock.timers.tick(1900);
  await flush();
  assert.equal(direct.status, "Working…");
  finishing = true;
  t.mock.timers.tick(900);
  await flush();
  assert.equal(direct.status, "Finishing…");
  assert.ok(!sends.some(event => event.type === "response.create"));
  record(first);
  commit("unfinished");
  const old = channel!;
  first.stop();
  ready = true;
  const second = await connect();
  t.after(() => { second.stop(); direct.end(); });
  old.emit("conversation.item.input_audio_transcription.completed", { item_id: "unfinished", transcript: "stale" });
  commit("a");
  final("a", "first");
  t.mock.timers.tick(900);
  await flush();
  assert.match(sends.at(-1).response.input[0].content[0].text, /first full answer/);
  assert.doesNotMatch(sends.at(-1).response.input[0].content[0].text, /:\/\//);
  assert.match(direct.answer!.text, /github.com/);
  play("one");
  assert.match(sends.at(-1).response.input[0].content[0].text, /second full answer/);
  channel!.emit("response.output_audio_transcript.done", { response_id: "one", transcript: "First, briefly." });
  channel!.emit("response.created", { response: { id: "two" } });
  channel!.emit("output_audio_buffer.started", { response_id: "two" });
  channel!.emit("response.output_audio_transcript.done", { response_id: "two", transcript: "Not all heard." });
  second.startTalking();
  assert.equal(speaker.muted, true);
  assert.equal(sends.at(-1).type, "output_audio_buffer.clear");
  push(audio);
  second.finishTalking();
  push(null);
  commit("stop");
  final("stop", "Stop!");
  channel!.emit("output_audio_buffer.cleared", { response_id: "two" });
  channel!.emit("response.done", { response: { id: "two", status: "cancelled" } });
  await flush();
  assert.equal(speaker.muted, false);
  record(second);
  commit("stop-reading");
  final("stop-reading", "Stop reading this aloud.");
  await flush();
  assert.equal(writes.length, 4);
  assert.equal(writes[3].submissionId, writes[0].submissionId);
  assert.equal(writes[3].text, "First, briefly.");
  assert.equal(direct.answer, undefined);
  // The clear acknowledgment can trail speech. Persist task identity before
  // the new turn without claiming the generated transcript was heard.
  updates.observe([{ id: "build", title: "Build", project: "Other",
    event: { id: "update", detail: "[Build](controller://project/test) passed. https://github.com/org/project/actions/123" } }]);
  t.mock.timers.tick(3000);
  await flush();
  t.mock.timers.tick(1100);
  assert.match(sends.at(-1).response.input[0].content[0].text, /Build passed/);
  assert.doesNotMatch(sends.at(-1).response.input[0].content[0].text, /:\/\//);
  channel!.emit("response.created", { response: { id: "notice" } });
  channel!.emit("output_audio_buffer.started", { response_id: "notice" });
  channel!.emit("response.output_audio_transcript.done", { response_id: "notice", transcript: "Unheard words." });
  record(second);
  commit("c");
  final("c", "What passed?");
  channel!.emit("output_audio_buffer.cleared", { response_id: "notice" });
  channel!.emit("response.done", { response: { id: "notice", status: "cancelled" } });
  record(second);
  commit("work");
  final("work", "Stop the build.");
  record(second);
  commit("hangup");
  second.stop();
  direct.end();
  final("hangup", "Do not send");
  await flush();
  assert.deepEqual(writes.slice(4).map(row => row.text), ["Other · Build · Build passed.", "What passed?", "Stop the build."]);
  assert.equal(writes[4].partial, true);
  assert.equal(writes[4].kind, "announcement");
  assert.deepEqual(updates.next(), []);
});
