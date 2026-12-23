export const SAMPLE_RATE = 16_000;
const WINDOW = 10 * SAMPLE_RATE;

/** The last seconds of speech, with silence between phrases. The voice-change model hears more changes with it. */
export class RecentAudio {
  private readonly window = new Float32Array(WINDOW);
  private end = 0;

  /** Adds a phrase and returns a copy of the window, which then ends with that phrase. */
  add(samples: Float32Array, startSeconds: number): Float32Array {
    const end = Math.round(startSeconds * SAMPLE_RATE) + samples.length;
    const moved = Math.min(WINDOW, end - this.end);
    this.window.copyWithin(0, moved);
    this.window.fill(0, WINDOW - moved);
    this.window.set(samples, WINDOW - samples.length);
    this.end = end;
    return this.window.slice();
  }
}
