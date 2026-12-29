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
  let attempt = 0;
  class Channel {
    readyState = "open";
    onmessage?: (msg: { data: string }) => void;
    send(data: string) { sends.push(JSON.parse(data)); }
    close() {}
    emit(type: string, fields = {}) { this.onmessage?.({ data: JSON.stringify({ type, ...fields }) }); }
  }
  class Peer {
    createDataChannel() { return channel = new Channel(); }
    async createOffer() { return { sdp: "v=0" }; }
    async setLocalDescription() {}
    async setRemoteDescription() { channel.emit("session.created"); }
    close() {}
  }
  for (const [key, value] of Object.entries({
    RTCPeerConnection: Peer,
    navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [], getAudioTracks: () => [] }) } },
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
          ? { status: "answered", text: body.token + " full answer", clipped: false }
          : { status: "pending" });
      default: throw new Error(url);
    }
  });
  async function connect() {
    const voice = new RealtimeVoice({} as HTMLAudioElement, updates, () => {}, () => {},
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
  commit("a");
  commit("b");
  final("b", "second");
  await flush();
  assert.equal(writes.length, 0);
  final("a", "first");
  final("a", "first");
  await flush();
  assert.deepEqual(writes.map(row => row.text), ["first", "first", "second"]);
  assert.deepEqual(writes[0], writes[1]);
  assert.equal(writes[0].reasoningEffort, "high");
  assert.equal(writes[0].origin, "user");
  assert.equal(sends.length, 0);
  t.mock.timers.tick(1900);
  await flush();
  assert.match(sends.at(-1).response.instructions, /waiting/);
  first.stop();
  ready = true;
  const second = await connect();
  t.after(() => { second.stop(); direct.end(); });
  commit("a");
  final("a", "first");
  t.mock.timers.tick(900);
  await flush();
  assert.match(sends.at(-1).response.input[0].content[0].text, /first full answer/);
  play("one");
  assert.match(sends.at(-1).response.input[0].content[0].text, /second full answer/);
  channel!.emit("response.output_audio_transcript.done", { response_id: "one", transcript: "First, briefly." });
  channel!.emit("response.created", { response: { id: "two" } });
  channel!.emit("output_audio_buffer.started", { response_id: "two" });
  second.interrupt();
  assert.equal(sends.at(-1).type, "output_audio_buffer.clear");
  channel!.emit("output_audio_buffer.cleared", { response_id: "two" });
  channel!.emit("response.done", { response: { id: "two", status: "cancelled" } });
  await flush();
  assert.equal(writes.length, 4);
  assert.equal(writes[3].submissionId, writes[0].submissionId);
  assert.equal(writes[3].text, "First, briefly.");
  assert.equal(direct.answer, undefined);
  direct.record("Build passed.");
  commit("c");
  final("c", "What passed?");
  second.stop();
  direct.end();
  await flush();
  assert.deepEqual(writes.slice(4).map(row => row.text), ["Build passed.", "What passed?"]);
});
