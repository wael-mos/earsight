import type { SoundPiece } from './webm-sound.ts';

export interface Box {
  type: string;
  dataAt: number;
  end: number;
}

const TFHD_BASE_DATA_OFFSET = 0x1;
const TFHD_SAMPLE_DESCRIPTION = 0x2;
const TFHD_DEFAULT_DURATION = 0x8;
const TRUN_DATA_OFFSET = 0x1;
const TRUN_FIRST_SAMPLE_FLAGS = 0x4;
const TRUN_DURATION = 0x100;
const TRUN_SIZE = 0x200;
const TRUN_FLAGS = 0x400;
const TRUN_COMPOSITION = 0x800;

export const u32 = (bytes: Uint8Array, at: number) =>
  ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0;
export const u64 = (bytes: Uint8Array, at: number) => u32(bytes, at) * 2 ** 32 + u32(bytes, at + 4);
const flagsOf = (bytes: Uint8Array, box: Box) => u32(bytes, box.dataAt) & 0xffffff;

/** Undefined when the bytes end before the box header does. */
export function boxAt(bytes: Uint8Array, at: number): Box | undefined {
  if (at + 8 > bytes.length) return undefined;
  const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
  let size = u32(bytes, at);
  let header = 8;
  if (size === 1) {
    if (at + 16 > bytes.length) return undefined;
    size = u64(bytes, at + 8);
    header = 16;
  }
  if (size === 0) throw new Error('This MP4 file does not tell how long its pieces are.');
  if (size < header) throw new Error('This is not MP4.');
  return { type, dataAt: at + header, end: at + size };
}

export function* children(bytes: Uint8Array, at: number, end: number): Generator<Box> {
  for (let box = boxAt(bytes, at); box && box.end <= end; box = boxAt(bytes, box.end)) yield box;
}

export function find(bytes: Uint8Array, within: Box, ...path: string[]): Box | undefined {
  let box: Box | undefined = within;
  for (const type of path) box = box && [...children(bytes, box.dataAt, box.end)].find((child) => child.type === type);
  return box;
}

export function join(parts: Uint8Array[]): Uint8Array {
  const joined = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.length;
  }
  return joined;
}

/** Times of a sound track, from the header that comes before its fragments. */
function trackOf(moov: Uint8Array, box: Box): { timescale: number; defaultDuration: number } {
  const mdhd = find(moov, box, 'trak', 'mdia', 'mdhd');
  if (!mdhd) throw new Error('This MP4 file has no track timing.');
  const stsd = find(moov, box, 'trak', 'mdia', 'minf', 'stbl', 'stsd');
  if (stsd && boxAt(moov, stsd.dataAt + 8)?.type === 'enca') throw new Error('This sound is encrypted.');
  const timescale = u32(moov, mdhd.dataAt + (moov[mdhd.dataAt] === 1 ? 20 : 12));
  const trex = find(moov, box, 'mvex', 'trex');
  return { timescale, defaultDuration: trex ? u32(moov, trex.dataAt + 12) : 0 };
}

/** Start and length in track units, from a fragment's header. */
function timesOf(moof: Uint8Array, box: Box, defaultDuration: number): { start: number; length: number } {
  let start: number | undefined;
  let length = 0;
  for (const traf of children(moof, box.dataAt, box.end)) {
    if (traf.type !== 'traf') continue;
    let fallback = defaultDuration;
    for (const part of children(moof, traf.dataAt, traf.end)) {
      const flags = flagsOf(moof, part);
      if (part.type === 'tfhd') {
        let at = part.dataAt + 8;
        if (flags & TFHD_BASE_DATA_OFFSET) at += 8;
        if (flags & TFHD_SAMPLE_DESCRIPTION) at += 4;
        if (flags & TFHD_DEFAULT_DURATION) fallback = u32(moof, at);
      } else if (part.type === 'tfdt') {
        start ??= moof[part.dataAt] === 1 ? u64(moof, part.dataAt + 4) : u32(moof, part.dataAt + 4);
      } else if (part.type === 'trun') {
        const samples = u32(moof, part.dataAt + 4);
        let at = part.dataAt + 8 + (flags & TRUN_DATA_OFFSET ? 4 : 0) + (flags & TRUN_FIRST_SAMPLE_FLAGS ? 4 : 0);
        const stride = [TRUN_DURATION, TRUN_SIZE, TRUN_FLAGS, TRUN_COMPOSITION].filter((flag) => flags & flag).length * 4;
        for (let sample = 0; sample < samples; sample++, at += stride) length += flags & TRUN_DURATION ? u32(moof, at) : fallback;
      }
    }
  }
  if (start === undefined) throw new Error('This MP4 fragment does not tell when it starts.');
  return { start, length };
}

/** Cuts fragmented MP4 sound, which arrives in parts of any size, into pieces that can be decoded on their own. */
export class Mp4Sound {
  private pending: Uint8Array = new Uint8Array();
  private header: Uint8Array[] = [];
  private track: { timescale: number; defaultDuration: number } | undefined;
  private fragment: { bytes: Uint8Array; start: number; length: number } | undefined;

  push(bytes: Uint8Array): SoundPiece[] {
    this.pending = join([this.pending, bytes]);
    const pieces: SoundPiece[] = [];
    for (let box = boxAt(this.pending, 0); box && box.end <= this.pending.length; box = boxAt(this.pending, 0)) {
      const whole = this.pending.slice(0, box.end);
      this.pending = this.pending.slice(box.end);
      if (box.type === 'ftyp') {
        this.header = [whole];
        this.track = undefined;
      } else if (box.type === 'moov') {
        this.header.push(whole);
        this.track = trackOf(whole, box);
      } else if (box.type === 'moof') {
        if (!this.track) throw new Error('This MP4 fragment came before its header.');
        this.fragment = { bytes: whole, ...timesOf(whole, box, this.track.defaultDuration) };
      } else if (box.type === 'mdat' && this.fragment && this.track) {
        const { timescale } = this.track;
        const { start, length } = this.fragment;
        pieces.push({
          init: join(this.header),
          bytes: join([this.fragment.bytes, whole]),
          startSeconds: start / timescale,
          endSeconds: (start + length) / timescale,
        });
        this.fragment = undefined;
      }
    }
    return pieces;
  }

  /** The rest of an unfinished piece will not come. */
  abort(): void {
    this.pending = new Uint8Array();
    this.fragment = undefined;
  }
}
