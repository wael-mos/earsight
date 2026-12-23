declare const sampleRate: number;
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}

const BATCH_FRAMES = Math.round(sampleRate * 0.032);

/** Copies audio to the speech worker in ~32 ms batches. It shares the playback thread, so it does nothing else. */
class CaptureProcessor extends AudioWorkletProcessor {
  private left = new Float32Array(BATCH_FRAMES);
  private right = new Float32Array(BATCH_FRAMES);
  private filled = 0;
  private worker: MessagePort | undefined;

  constructor() {
    super();
    this.port.onmessage = (event: MessageEvent<MessagePort>) => (this.worker = event.data);
  }

  process([input]: Float32Array[][]): boolean {
    const left = input?.[0];
    if (!left || !this.worker) return true;
    const right = input[1] ?? left;
    let read = 0;
    while (read < left.length) {
      const count = Math.min(left.length - read, BATCH_FRAMES - this.filled);
      this.left.set(left.subarray(read, read + count), this.filled);
      this.right.set(right.subarray(read, read + count), this.filled);
      this.filled += count;
      read += count;
      if (this.filled === BATCH_FRAMES) {
        this.worker.postMessage([this.left, this.right], [this.left.buffer, this.right.buffer]);
        this.left = new Float32Array(BATCH_FRAMES);
        this.right = new Float32Array(BATCH_FRAMES);
        this.filled = 0;
      }
    }
    return true;
  }
}

registerProcessor('capture', CaptureProcessor);
