export type TalkState = "idle" | "recording" | "transcribing" | "empty";

// Match the whole utterance so requests like "stop the build" still reach
// the coordinator. Playback has already been interrupted on press.
export function isPlaybackStop(text: string) {
  const words = text.toLowerCase().replace(/[.,!?…¡¿]+/g, " ").trim().replace(/\s+/g, " ");
  const command = words.replace(/^(?:can|could|would) you /, "").replace(/^please | please$/g, "");
  return /^stop(?: (?:speaking|talking|reading(?: (?:this|that|it))?(?: aloud| out loud)?|(?:playing )?(?:the )?audio|(?:the )?playback))?$/.test(command);
}

// Direct calls receive WebRTC playback only. Sending PCM and the commit on
// the same ordered channel avoids racing RTP packets against a stop event.
export class PushToTalk {
  private context = new AudioContext({ sampleRate: 24000 });
  private source: MediaStreamAudioSourceNode;
  private node?: AudioWorkletNode;
  private timeout?: ReturnType<typeof setTimeout>;
  private awaitingCommit = false;
  private canceledCommits = 0;
  private item?: string;
  private seen = new Set<string>();
  state: TalkState = "idle";

  constructor(
    private stream: MediaStream,
    private send: (event: object) => void,
    private changed: () => void,
    private fail: (error: Error) => void,
    private submit: (id: string, text: string) => void,
  ) {
    this.source = this.context.createMediaStreamSource(stream);
  }

  async prepare() {
    await this.context.audioWorklet.addModule(new URL("./talk-processor.js", import.meta.url));
  }

  get busy() { return this.state === "recording" || this.state === "transcribing"; }

  private enable(enabled: boolean) {
    for (const track of this.stream.getAudioTracks()) track.enabled = enabled;
  }

  start() {
    if (this.busy) return;
    const node = this.node = new AudioWorkletNode(this.context, "talk-processor", { numberOfOutputs: 0 });
    let length = 0;
    let audible = 0;
    node.port.onmessage = ({ data }: MessageEvent<Int16Array | null>) => {
      if (this.node !== node) return;
      if (data) {
        length += data.length;
        for (const sample of data) if (Math.abs(sample) > 160) audible++;
        const audio = btoa(String.fromCharCode(...new Uint8Array(data.buffer)));
        this.send({ type: "input_audio_buffer.append", audio });
      } else {
        this.disconnect();
        // Reject silence and clips shorter than the minimum commit duration.
        if (length < 2400 || audible < 240) {
          this.send({ type: "input_audio_buffer.clear" });
          this.reset("empty");
          return;
        }
        this.awaitingCommit = true;
        this.send({ type: "input_audio_buffer.commit" });
      }
    };
    const failed = () => {
      if (this.node === node) this.fail(new Error("Recording interrupted. Reconnect to try again."));
    };
    node.onprocessorerror = failed;
    void this.context.resume().catch(failed);
    this.source.connect(node);
    this.enable(true);
    this.state = "recording";
    this.changed();
  }

  finish() {
    if (this.state !== "recording") return;
    this.enable(false);
    this.state = "transcribing";
    this.node!.port.postMessage("stop");
    this.timeout = setTimeout(() => this.fail(new Error("Transcription timed out. Reconnect to try again.")), 30000);
    this.changed();
  }

  committed(id: string) {
    if (this.seen.has(id)) return;
    this.seen.add(id);
    // Commit acknowledgments are ordered. A canceled commit still owns its
    // acknowledgment even if another recording finishes before it arrives.
    if (this.canceledCommits) {
      this.canceledCommits--;
      return;
    }
    if (!this.awaitingCommit) return;
    this.awaitingCommit = false;
    this.item = id;
  }

  expects(id?: string) {
    return !!this.item && this.item === id;
  }

  completed(id: string, transcript: string) {
    if (!this.expects(id)) return;
    const text = transcript.trim();
    if (text && !isPlaybackStop(text)) this.submit(id, text);
    this.reset(text ? "idle" : "empty");
  }

  cancel() {
    if (!this.busy) return;
    if (this.awaitingCommit) this.canceledCommits++;
    if (this.node) this.send({ type: "input_audio_buffer.clear" });
    this.reset("idle");
  }

  private disconnect() {
    this.enable(false);
    this.source.disconnect();
    this.node?.port.close();
    this.node = undefined;
  }

  private reset(state: TalkState) {
    clearTimeout(this.timeout);
    this.disconnect();
    this.item = undefined;
    this.awaitingCommit = false;
    this.state = state;
    this.changed();
  }

  close() {
    clearTimeout(this.timeout);
    this.disconnect();
    void this.context.close();
  }
}
