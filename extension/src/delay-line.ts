/**
 * How late protected sound is played. A finished caption is ready a median 5.8 s and at most 9.6 s after its singing
 * starts (2026-12-24, 3 songs), and at 9 s 95% of them are on screen before they are sung.
 */
export const SOUND_DELAY_SECONDS = 9;

/** What the page's protected player is doing: the delayed sound follows it. */
export type SoundDelay = 'off' | 'playing' | 'paused' | 'seeking';

/** One render quantum of the audio thread. */
const BLOCK_FRAMES = 128;

/** A paused player sends exact silence after a short tail, so louder sound that lasts this long is not its own. */
const AUDIBLE_PEAK = 0.001;
const OTHER_SOUND_SECONDS = 0.5;

const isAudible = (sample: number) => Math.abs(sample) > AUDIBLE_PEAK;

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
  private readonly otherSoundBlocks: number;
  /** Blocks of sound in a row while the player is paused. */
  private audibleBlocks = 0;

  constructor(sampleRate: number, seconds = SOUND_DELAY_SECONDS) {
    this.capacity = Math.ceil((seconds * sampleRate) / BLOCK_FRAMES);
    this.left = new Float32Array(this.capacity * BLOCK_FRAMES);
    this.right = new Float32Array(this.capacity * BLOCK_FRAMES);
    this.times = new Float64Array(this.capacity);
    this.otherSoundBlocks = Math.ceil((OTHER_SOUND_SECONDS * sampleRate) / BLOCK_FRAMES);
  }

  set(state: SoundDelay): void {
    if (state === 'off' || state === 'seeking') this.count = 0;
    this.state = state === 'seeking' ? 'playing' : state;
    this.audibleBlocks = 0;
  }

  /**
   * Takes in a block that came in at `time` and writes the block to play into `outLeft` and `outRight`. Returns when
   * the played block came in, or undefined when nothing is played yet. Without a delay the block goes straight out.
   */
  process(inLeft: Float32Array, inRight: Float32Array, time: number, outLeft: Float32Array, outRight: Float32Array): number | undefined {
    if (this.state === 'paused') {
      this.audibleBlocks = inLeft.some(isAudible) || inRight.some(isAudible) ? this.audibleBlocks + 1 : 0;
      // Something else plays in the tab, which must never stay silent.
      if (this.audibleBlocks >= this.otherSoundBlocks) this.set('off');
    }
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
