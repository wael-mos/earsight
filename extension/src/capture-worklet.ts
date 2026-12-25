import { DelayLine, type DelayChange } from './delay-line.ts';

declare const sampleRate: number;
declare const currentTime: number;
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}

const BATCH_FRAMES = Math.round(sampleRate * 0.032);
/** How often the playing position is told, as often as captions need it. */
const REPORT_SECONDS = 0.1;

/** Copies audio to the speech worker in ~32 ms batches. */
class Copier {
  private left = new Float32Array(BATCH_FRAMES);
  private right = new Float32Array(BATCH_FRAMES);
  private filled = 0;

  constructor(private readonly worker: MessagePort) {}

  copy(left: Float32Array, right: Float32Array): void {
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
  }
}

/** What the worklet is told: where to copy the sound to, or what the page's protected player does. */
export type SoundCommand = { listener: MessagePort } | { delay: DelayChange };

/** Which second of the copied sound is being played, if any, and how many were copied. */
export interface SoundReport {
  playing: number | undefined;
  heard: number;
}

/** Plays the captured tab and copies it for the recogniser. It is on the playback thread, so it does nothing else. */
class TabSoundProcessor extends AudioWorkletProcessor {
  private copier: Copier | undefined;
  private readonly line = new DelayLine(sampleRate, (left, right) => this.copier?.copy(left, right));
  private reportedAt = -Infinity;

  constructor() {
    super();
    this.port.onmessage = ({ data }: MessageEvent<SoundCommand>) => {
      if ('delay' in data) return this.line.set(data.delay);
      this.copier = new Copier(data.listener);
      this.line.startHearing();
    };
  }

  process([input]: Float32Array[][], [output]: Float32Array[][]): boolean {
    const left = output?.[0];
    if (!left) return true;
    const right = output[1] ?? left;
    const inLeft = input?.[0] ?? new Float32Array(left.length);
    const playing = this.line.process(inLeft, input?.[1] ?? inLeft, currentTime, left, right);
    if (currentTime - this.reportedAt >= REPORT_SECONDS) {
      this.reportedAt = currentTime;
      this.port.postMessage({ playing, heard: this.line.heardSeconds } satisfies SoundReport);
    }
    return true;
  }
}

registerProcessor('tab-sound', TabSoundProcessor);
