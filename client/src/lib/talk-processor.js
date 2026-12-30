// One processor per press. Queue the partial block before the stop marker so
// the data channel can commit exactly the samples captured by this recording.
class TalkProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Int16Array(2400);
    this.used = 0;
    this.port.onmessage = () => {
      this.stopped = true;
      if (this.used) this.port.postMessage(this.samples.slice(0, this.used));
      this.port.postMessage(null);
    };
  }

  process(inputs) {
    if (this.stopped) return false;
    const input = inputs[0]?.[0];
    if (!input) return true;
    for (const sample of input) {
      this.samples[this.used++] = Math.round(Math.max(-1, Math.min(1, sample)) * 32767);
      if (this.used === this.samples.length) {
        this.port.postMessage(this.samples);
        this.used = 0;
      }
    }
    return true;
  }
}

registerProcessor("talk-processor", TalkProcessor);
