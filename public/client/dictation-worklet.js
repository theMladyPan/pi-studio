/* Convert the browser's actual-rate input to mono PCM16 LE, without resetting at block boundaries. */
class StudioDictation extends AudioWorkletProcessor {
  constructor({ processorOptions: { targetRate, maxSeconds } }) {
    super();
    this.rate = targetRate;
    this.limit = targetRate * maxSeconds;
    this.samples = 0;
    this.left = sampleRate;
    this.sum = 0;
    this.chunk = new DataView(new ArrayBuffer((targetRate / 10) * 2));
    this.used = 0;
    this.finished = false;
    this.port.onmessage = ({ data }) => {
      if (data === "flush") this.finish();
    };
  }

  flushChunk() {
    if (!this.used) return;
    const buffer = this.chunk.buffer.slice(0, this.used);
    this.port.postMessage({ type: "pcm", buffer }, [buffer]);
    this.used = 0;
  }

  write(value) {
    const clamped = Math.max(-1, Math.min(1, value));
    this.chunk.setInt16(this.used, Math.round(clamped * (clamped < 0 ? 32768 : 32767)), true);
    this.used += 2;
    this.samples += 1;
    if (this.used === this.chunk.byteLength) this.flushChunk();
  }

  finish() {
    if (this.finished) return;
    this.finished = true;
    if (this.samples < this.limit && this.left < sampleRate) this.write(this.sum / (sampleRate - this.left));
    this.flushChunk();
    this.port.postMessage({ type: "flushed" });
  }

  process([channels]) {
    if (this.finished) return false;
    if (!channels?.length) return true;
    for (let frame = 0; frame < channels[0].length; frame++) {
      let mono = 0;
      for (const channel of channels) mono += channel[frame];
      mono /= channels.length;
      // Each input sample spans `rate` ticks, each output sample `sampleRate` ticks. Average the
      // overlap (including the partial bin from the prior block) to downsample without dropping frames.
      let ticks = this.rate;
      while (ticks >= this.left) {
        ticks -= this.left;
        this.write((this.sum + mono * this.left) / sampleRate);
        this.left = sampleRate;
        this.sum = 0;
        if (this.samples === this.limit) {
          this.finish();
          return false;
        }
      }
      this.sum += mono * ticks;
      this.left -= ticks;
    }
    // Never copy the input to the output: the connected destination renders silence.
    return true;
  }
}

registerProcessor("studio-dictation", StudioDictation);
