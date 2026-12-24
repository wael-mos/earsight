import type { SoundPiece } from './webm-sound.ts';

/** Kilobits per second by header index: MPEG-1 Layer III, then MPEG-2 and 2.5 Layer III. */
const BITRATES = [
  [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
];
const SAMPLE_RATES = [44100, 48000, 32000];
const VERSION_1 = 3;
const VERSION_2_5 = 0;
const LAYER_3 = 1;

const NOT_A_FRAME = 'not a frame';

/** Length and duration of the Layer III frame at `at`, undefined when its header is not all there yet. */
function frameAt(bytes: Uint8Array, at: number): { length: number; seconds: number } | typeof NOT_A_FRAME | undefined {
  if (at + 4 > bytes.length) return undefined;
  const [b0, b1, b2] = [bytes[at]!, bytes[at + 1]!, bytes[at + 2]!];
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return NOT_A_FRAME;
  const version = (b1 >> 3) & 3;
  const bitrateIndex = b2 >> 4;
  const rateIndex = (b2 >> 2) & 3;
  if (version === 1 || ((b1 >> 1) & 3) !== LAYER_3 || bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) {
    return NOT_A_FRAME;
  }
  const isVersion1 = version === VERSION_1;
  const sampleRate = SAMPLE_RATES[rateIndex]! / (isVersion1 ? 1 : version === VERSION_2_5 ? 4 : 2);
  const samples = isVersion1 ? 1152 : 576;
  const bitrate = BITRATES[isVersion1 ? 0 : 1]![bitrateIndex]! * 1000;
  const length = Math.floor((samples / 8) * (bitrate / sampleRate)) + ((b2 >> 1) & 1);
  return { length, seconds: samples / sampleRate };
}

/** An ID3v2 tag at `at`: its whole length, or undefined when its header is not all there yet. */
function tagAt(bytes: Uint8Array, at: number): number | undefined {
  if (at + 10 > bytes.length) return undefined;
  const size = (bytes[at + 6]! << 21) | (bytes[at + 7]! << 14) | (bytes[at + 8]! << 7) | bytes[at + 9]!;
  return 10 + size + (bytes[at + 5]! & 0x10 ? 10 : 0);
}

const isTag = (bytes: Uint8Array, at: number) =>
  at + 3 <= bytes.length && bytes[at] === 0x49 && bytes[at + 1] === 0x44 && bytes[at + 2] === 0x33;

/**
 * Cuts MP3 sound into pieces of whole frames. An MP3 stream has no times of its own: the browser places each part
 * where the one before ended, so times here start at each part, as `timestampOffset` does. A frame cut between two
 * parts belongs to the second, as in the browser.
 */
export class Mp3Sound {
  private pending: Uint8Array = new Uint8Array();

  push(bytes: Uint8Array): SoundPiece[] {
    const data = new Uint8Array(this.pending.length + bytes.length);
    data.set(this.pending);
    data.set(bytes, this.pending.length);
    const frames: Uint8Array[] = [];
    let seconds = 0;
    let at = 0;
    while (at < data.length) {
      if (isTag(data, at)) {
        const length = tagAt(data, at);
        if (length === undefined || at + length > data.length) break;
        at += length;
        continue;
      }
      const frame = frameAt(data, at);
      if (frame === undefined) break;
      if (frame === NOT_A_FRAME) {
        at++;
        continue;
      }
      if (at + frame.length > data.length) break;
      frames.push(data.subarray(at, at + frame.length));
      seconds += frame.seconds;
      at += frame.length;
    }
    this.pending = data.slice(at);
    if (frames.length === 0) return [];
    const joined = new Uint8Array(frames.reduce((length, frame) => length + frame.length, 0));
    let offset = 0;
    for (const frame of frames) {
      joined.set(frame, offset);
      offset += frame.length;
    }
    return [{ init: new Uint8Array(), bytes: joined, startSeconds: 0, endSeconds: seconds }];
  }

  /** The rest of an unfinished frame will not come. */
  abort(): void {
    this.pending = new Uint8Array();
  }
}

/** A whole MP3 file read from its start, so that times run on from one part to the next. */
export class Mp3FileSound {
  private readonly frames = new Mp3Sound();
  private seconds = 0;

  push(bytes: Uint8Array): SoundPiece[] {
    return this.frames.push(bytes).map((piece) => {
      const startSeconds = this.seconds;
      this.seconds += piece.endSeconds;
      return { ...piece, startSeconds, endSeconds: this.seconds };
    });
  }
}
