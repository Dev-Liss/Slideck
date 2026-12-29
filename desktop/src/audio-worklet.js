// ==========================================================================
// Slideck Desktop — Real-Time 16 kHz PCM Capture AudioWorklet
// Runs on the Web Audio rendering thread so PDF rendering & UI updates never
// drop microphone frames.
// ==========================================================================

class SlideckPcmProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const processorOptions = (options && options.processorOptions) || {};
    const targetChunkMs = Number(processorOptions.chunkMs) || 100;
    this.chunkSize = Math.max(
      256,
      Math.round((sampleRate * targetChunkMs) / 1000)
    );
    this.buffer = new Float32Array(this.chunkSize);
    this.offset = 0;
  }

  process(inputs) {
    const input = inputs && inputs[0];
    if (!input || !input[0]) return true;

    const channel = input[0];
    let readIndex = 0;

    while (readIndex < channel.length) {
      const remaining = this.chunkSize - this.offset;
      const copyCount = Math.min(remaining, channel.length - readIndex);
      this.buffer.set(
        channel.subarray(readIndex, readIndex + copyCount),
        this.offset
      );
      this.offset += copyCount;
      readIndex += copyCount;

      if (this.offset >= this.chunkSize) {
        const payload = this.buffer;
        this.port.postMessage(
          {
            samples: payload,
            sampleRate
          },
          [payload.buffer]
        );
        this.buffer = new Float32Array(this.chunkSize);
        this.offset = 0;
      }
    }

    return true;
  }
}

registerProcessor("slideck-pcm-processor", SlideckPcmProcessor);
