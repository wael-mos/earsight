/**
 * How far the captions are ahead of protected sound. A finished caption is ready a median 5.8 s and at most 9.6 s after
 * its singing starts (2026-12-24, 3 songs), and at 9 s 95% of them are on screen before they are sung.
 */
export const SOUND_DELAY_SECONDS = 9;

/**
 * How fast the page's player runs until it is that far ahead of what is heard. Its sound is played at normal speed all
 * the time. A faster player would lose more of the highest tones: at 1.5 those above 16 kHz are gone.
 */
export const FAST_RATE = 1.5;

/** What the page's protected player is doing: the sound that is played follows it. */
export type SoundDelay = 'off' | 'playing' | 'paused' | 'seeking';

export interface DelayChange {
  state: SoundDelay;
  /** Whether the player runs at `FAST_RATE`. */
  fast: boolean;
  /** When the change is heard in the captured sound, in the time of `process`. */
  from: number;
}

/** One render quantum of the audio thread. */
const BLOCK_FRAMES = 128;

/** Enough sound to start with, so that word of a change arrives before its sound. */
const START_SECONDS = 0.25;
/** The player goes back to normal speed a moment after it is far enough ahead. */
const SPARE_SECONDS = 1.5;
/** `playing` is told a moment after the sound began. */
const EARLY_SECONDS = 0.03;

/** A paused player sends exact silence after a short tail, so louder sound that lasts this long is not its own. */
const AUDIBLE_PEAK = 0.001;
const OTHER_SOUND_SECONDS = 0.5;

const isAudible = (sample: number) => Math.abs(sample) > AUDIBLE_PEAK;

/** Samples on each side that a sample between two others is worked out from. */
const REACH = 32;
/** Positions go in thirds of a sample: at 1.5 times the speed, a sample of normal speed lies every two thirds. */
const THIRDS = 3;
const FAST_STEP = THIRDS / FAST_RATE;
const BETWEEN = [1, 2].map((third) =>
  Float32Array.from({ length: 2 * REACH }, (_, i) => {
    const distance = i - (REACH - 1) - third / THIRDS;
    const window = 0.5 + 0.5 * Math.cos((Math.PI * distance) / REACH);
    return (window * Math.sin(Math.PI * distance)) / (Math.PI * distance);
  }),
);

type Hear = (left: Float32Array, right: Float32Array) => void;

/** Gives sound of a player that partly runs fast back at normal speed, in blocks. */
class NormalSpeed {
  /** The last samples of the block before, then the present block. */
  private readonly left = new Float32Array(2 * REACH + BLOCK_FRAMES);
  private readonly right = new Float32Array(2 * REACH + BLOCK_FRAMES);
  private wasFast = false;
  /** Where the next sample is read, in thirds, counted from the start of the samples above. */
  private next = THIRDS * (2 * REACH + BLOCK_FRAMES);
  private readonly outLeft = new Float32Array(BLOCK_FRAMES);
  private readonly outRight = new Float32Array(BLOCK_FRAMES);
  private filled = 0;

  constructor(private readonly deliver: Hear) {}

  push(left: Float32Array, right: Float32Array, fast: boolean): void {
    for (const [samples, added] of [[this.left, left], [this.right, right]] as const) {
      samples.copyWithin(0, BLOCK_FRAMES);
      samples.set(added, 2 * REACH);
    }
    this.next -= THIRDS * BLOCK_FRAMES;
    while (this.next < THIRDS * (REACH + BLOCK_FRAMES)) {
      const at = Math.floor(this.next / THIRDS);
      const third = this.next % THIRDS;
      const isFast = at < 2 * REACH ? this.wasFast : fast;
      if (!isFast && third > 0) {
        this.next += THIRDS - third;
        continue;
      }
      this.outLeft[this.filled] = sampleAt(this.left, at, third);
      this.outRight[this.filled] = sampleAt(this.right, at, third);
      if (++this.filled === BLOCK_FRAMES) {
        this.deliver(this.outLeft, this.outRight);
        this.filled = 0;
      }
      this.next += isFast ? FAST_STEP : THIRDS;
    }
    this.wasFast = fast;
  }
}

function sampleAt(samples: Float32Array, at: number, third: number): number {
  if (third === 0) return samples[at]!;
  const weights = BETWEEN[third - 1]!;
  let sum = 0;
  for (let i = 0; i < weights.length; i++) sum += samples[at - REACH + 1 + i]! * weights[i]!;
  return sum;
}

/**
 * Plays the captured sound, on time or behind a protected player that ran ahead. The recogniser gets the sound at normal
 * speed as soon as it comes in. Each block keeps its place in what the recogniser heard, so that captions can be shown
 * when their sound is played.
 */
export class DelayLine {
  private readonly left: Float32Array;
  private readonly right: Float32Array;
  private readonly places: Float64Array;
  private readonly capacity: number;
  private first = 0;
  private count = 0;
  private state: 'off' | 'playing' | 'paused' = 'off';
  /** Blocks to wait for after a start or a skip, before anything is played. 0 once it plays. */
  private wait = 0;
  private changes: { from: number; takesIn: boolean; fast: boolean }[] = [];
  private takesIn = false;
  private fast = false;
  private normalSpeed: NormalSpeed;
  private readonly otherSoundBlocks: number;
  /** Blocks of sound in a row while the player is paused. */
  private audibleBlocks = 0;
  private heardFrames = 0;

  constructor(
    private readonly sampleRate: number,
    private readonly hear: Hear,
    private readonly seconds = SOUND_DELAY_SECONDS,
  ) {
    this.capacity = this.blocksIn(seconds + SPARE_SECONDS);
    this.left = new Float32Array(this.capacity * BLOCK_FRAMES);
    this.right = new Float32Array(this.capacity * BLOCK_FRAMES);
    this.places = new Float64Array(this.capacity);
    this.otherSoundBlocks = this.blocksIn(OTHER_SOUND_SECONDS);
    this.normalSpeed = new NormalSpeed((left, right) => this.takeIn(left, right));
  }

  /** Seconds of sound the recogniser was given. */
  get heardSeconds(): number {
    return this.heardFrames / this.sampleRate;
  }

  /** The recogniser starts to listen here. */
  startHearing(): void {
    this.heardFrames = 0;
  }

  set({ state, fast, from }: DelayChange): void {
    const wasOff = this.state === 'off';
    this.audibleBlocks = 0;
    if (state === 'off' || state === 'seeking' || wasOff) this.clear();
    this.state = state === 'seeking' ? 'playing' : state;
    if (state === 'off') return;
    // A player that cannot run fast gets ahead by silence instead.
    if (this.wait > 0) this.wait = this.blocksIn(fast ? START_SECONDS : this.seconds);
    if (state === 'seeking') this.takesIn = false;
    // Sound that played on time until now goes on without a hole.
    if (state === 'playing' && wasOff) this.takesIn = true;
    const last = this.changes.at(-1) ?? { takesIn: this.takesIn, fast: this.fast };
    if (state === 'playing' && !last.takesIn) this.changes.push({ from: from - EARLY_SECONDS, takesIn: true, fast: last.fast });
    this.changes.push({ from, takesIn: state !== 'paused', fast });
  }

  /**
   * Takes in a block that came in at `time` and writes the block to play into `outLeft` and `outRight`. Returns which
   * second of what the recogniser heard is played, or undefined when nothing is.
   */
  process(inLeft: Float32Array, inRight: Float32Array, time: number, outLeft: Float32Array, outRight: Float32Array): number | undefined {
    while (this.changes.length > 0 && this.changes[0]!.from <= time) {
      const { takesIn, fast } = this.changes.shift()!;
      this.takesIn = takesIn;
      this.fast = fast;
    }
    if (this.state === 'paused') {
      this.audibleBlocks = inLeft.some(isAudible) || inRight.some(isAudible) ? this.audibleBlocks + 1 : 0;
      // Something else plays in the tab, which must never stay silent.
      if (this.audibleBlocks >= this.otherSoundBlocks) this.set({ state: 'off', fast: false, from: time });
    }
    if (this.state === 'off') {
      outLeft.set(inLeft);
      outRight.set(inRight);
      const place = this.heardSeconds;
      this.pass(inLeft, inRight);
      return place;
    }
    // A paused player sends silence. The recogniser needs it to finish the last phrase, but nobody has to hear it later.
    if (this.takesIn) this.normalSpeed.push(inLeft, inRight, this.fast);
    else this.pass(inLeft, inRight);
    outLeft.fill(0);
    outRight.fill(0);
    if (this.state === 'paused' || this.count === 0 || this.count < this.wait) return undefined;
    this.wait = 0;
    const at = this.first * BLOCK_FRAMES;
    outLeft.set(this.left.subarray(at, at + BLOCK_FRAMES));
    outRight.set(this.right.subarray(at, at + BLOCK_FRAMES));
    const place = this.places[this.first]!;
    this.drop();
    return place;
  }

  private takeIn(left: Float32Array, right: Float32Array): void {
    if (this.count === this.capacity) this.drop();
    const slot = (this.first + this.count) % this.capacity;
    this.left.set(left, slot * BLOCK_FRAMES);
    this.right.set(right, slot * BLOCK_FRAMES);
    this.places[slot] = this.heardSeconds;
    this.count++;
    this.pass(left, right);
  }

  private pass(left: Float32Array, right: Float32Array): void {
    this.heardFrames += left.length;
    this.hear(left, right);
  }

  private drop(): void {
    this.first = (this.first + 1) % this.capacity;
    this.count--;
  }

  private clear(): void {
    this.count = 0;
    this.wait = 1;
    this.changes = [];
    this.fast = false;
    this.normalSpeed = new NormalSpeed((left, right) => this.takeIn(left, right));
  }

  private blocksIn(seconds: number): number {
    return Math.ceil((seconds * this.sampleRate) / BLOCK_FRAMES);
  }
}
