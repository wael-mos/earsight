/**
 * How late protected sound is played. A finished caption is ready a median 5.8 s and at most 9.6 s after its singing
 * starts (2026-12-24, 3 songs), and at 9 s 95% of them are on screen before they are sung.
 */
export const SOUND_DELAY_SECONDS = 9;

/** What the page's protected player is doing: the delayed sound follows it. */
export type SoundDelay = 'off' | 'playing' | 'paused' | 'seeking';

/** One render quantum of the audio thread. */
const BLOCK_FRAMES = 128;

/**
 * Holds the captured sound back before it reaches the speakers. It has room for exactly the delay, so it never grows.
 * Each block keeps the time it came in, so that captions can be shown when their sound comes out.
 */
export class DelayLine {
  private readonly left: Float32Array;
  private readonly right: Float32Array;
  private readonly times: Float64Array;
  private readonly capacity: number;
  private first = 0;
  private count = 0;
  private state: SoundDelay = 'off';

  constructor(sampleRate: number, seconds = SOUND_DELAY_SECONDS) {
    this.capacity = Math.ceil((seconds * sampleRate) / BLOCK_FRAMES);
    this.left = new Float32Array(this.capacity * BLOCK_FRAMES);
    this.right = new Float32Array(this.capacity * BLOCK_FRAMES);
    this.times = new Float64Array(this.capacity);
  }

  set(state: SoundDelay): void {
    if (state === 'off' || state === 'seeking') this.count = 0;
    this.state = state === 'seeking' ? 'playing' : state;
  }

  /**
   * Takes in a block that came in at `time` and writes the block to play into `outLeft` and `outRight`. Returns when
   * the played block came in, or undefined when nothing is played yet. Without a delay the block goes straight out.
   */
  process(inLeft: Float32Array, inRight: Float32Array, time: number, outLeft: Float32Array, outRight: Float32Array): number | undefined {
    if (this.state === 'off' || inLeft.length !== BLOCK_FRAMES) {
      outLeft.set(inLeft);
      outRight.set(inRight);
      return time;
    }
    outLeft.fill(0);
    outRight.fill(0);
    // A paused player sends silence. Its sound waits, to be played when it plays again.
    if (this.state === 'paused') return undefined;
    let played: number | undefined;
    if (this.count === this.capacity) {
      const at = this.first * BLOCK_FRAMES;
      outLeft.set(this.left.subarray(at, at + BLOCK_FRAMES));
      outRight.set(this.right.subarray(at, at + BLOCK_FRAMES));
      played = this.times[this.first];
      this.first = (this.first + 1) % this.capacity;
      this.count--;
    }
    const slot = (this.first + this.count) % this.capacity;
    this.left.set(inLeft, slot * BLOCK_FRAMES);
    this.right.set(inRight, slot * BLOCK_FRAMES);
    this.times[slot] = time;
    this.count++;
    return played;
  }
}
