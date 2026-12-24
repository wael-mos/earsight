import { boxAt, children, find, join, u32, u64, type Box } from './mp4-sound.ts';
import type { SoundPiece } from './webm-sound.ts';

/** Longer pieces decode with less overhead, shorter ones are captioned sooner. */
const PIECE_SECONDS = 4;

interface Sample {
  offset: number;
  size: number;
  start: number;
  duration: number;
}

interface Track {
  timescale: number;
  samples: Sample[];
  /** The ADTS header that lets an AAC frame be decoded without the MP4 file around it. */
  header(size: number): number[];
}

const handlerOf = (moov: Uint8Array, trak: Box) => {
  const hdlr = find(moov, trak, 'mdia', 'hdlr');
  return hdlr && String.fromCharCode(...moov.subarray(hdlr.dataAt + 8, hdlr.dataAt + 12));
};

/** An MPEG-4 descriptor: a tag, then its length in up to four bytes of seven bits. */
function descriptorAt(bytes: Uint8Array, at: number): { tag: number; dataAt: number } {
  let length = 0;
  let dataAt = at + 1;
  for (let i = 0; i < 4; i++) {
    const byte = bytes[dataAt++]!;
    length = (length << 7) | (byte & 0x7f);
    if (!(byte & 0x80)) break;
  }
  return { tag: bytes[at]!, dataAt };
}

/** The AAC configuration in the sample entry, as ADTS headers need it. */
function adtsOf(moov: Uint8Array, stsd: Box): Track['header'] {
  const entry = boxAt(moov, stsd.dataAt + 8);
  if (entry?.type !== 'mp4a') throw new Error('Only AAC sound files can be read ahead.');
  const esds = [...children(moov, entry.dataAt + 28, entry.end)].find(({ type }) => type === 'esds');
  if (!esds) throw new Error('This AAC sound has no configuration.');
  const es = descriptorAt(moov, esds.dataAt + 4);
  const flags = moov[es.dataAt + 2]!;
  let at = es.dataAt + 3 + (flags & 0x80 ? 2 : 0) + (flags & 0x20 ? 2 : 0);
  if (flags & 0x40) at += 1 + moov[at]!;
  const decoderConfig = descriptorAt(moov, at);
  const specific = descriptorAt(moov, decoderConfig.dataAt + 13);
  if (es.tag !== 0x03 || decoderConfig.tag !== 0x04 || specific.tag !== 0x05) throw new Error('This AAC configuration cannot be read.');
  const [b0, b1] = [moov[specific.dataAt]!, moov[specific.dataAt + 1]!];
  const profile = (b0 >> 3) - 1;
  const rate = ((b0 & 7) << 1) | (b1 >> 7);
  const channels = (b1 >> 3) & 15;
  if (profile < 0 || profile > 3 || rate > 12) throw new Error('This AAC sound cannot be framed on its own.');
  return (size) => {
    const length = size + 7;
    return [0xff, 0xf1, (profile << 6) | (rate << 2) | (channels >> 2), ((channels & 3) << 6) | (length >> 11), (length >> 3) & 0xff, ((length & 7) << 5) | 0x1f, 0xfc];
  };
}

/** Where each AAC frame of the sound track is in the file, and when it plays. */
function trackOf(moov: Uint8Array, box: Box): Track {
  const trak = [...children(moov, box.dataAt, box.end)].find((child) => child.type === 'trak' && handlerOf(moov, child) === 'soun');
  if (!trak) throw new Error('This MP4 file has no sound.');
  const mdhd = find(moov, trak, 'mdia', 'mdhd')!;
  const timescale = u32(moov, mdhd.dataAt + (moov[mdhd.dataAt] === 1 ? 20 : 12));
  const stbl = find(moov, trak, 'mdia', 'minf', 'stbl');
  const table = (type: string) => stbl && find(moov, stbl, type);
  const [stsd, stts, stsc, stsz] = ['stsd', 'stts', 'stsc', 'stsz'].map(table);
  const stco = table('stco') ?? table('co64');
  if (!stsd || !stts || !stsc || !stsz || !stco) throw new Error('This MP4 file does not say where its sound is.');

  const fixedSize = u32(moov, stsz.dataAt + 4);
  const count = u32(moov, stsz.dataAt + 8);
  const sizeOf = (sample: number) => fixedSize || u32(moov, stsz.dataAt + 12 + sample * 4);
  const durations: number[] = [];
  for (let entry = 0, entries = u32(moov, stts.dataAt + 4); entry < entries; entry++) {
    const at = stts.dataAt + 8 + entry * 8;
    for (let n = u32(moov, at); n > 0; n--) durations.push(u32(moov, at + 4));
  }
  const wide = stco.type === 'co64';
  const chunks = u32(moov, stco.dataAt + 4);
  const chunkAt = (chunk: number) => (wide ? u64(moov, stco.dataAt + 8 + chunk * 8) : u32(moov, stco.dataAt + 8 + chunk * 4));
  const runs = u32(moov, stsc.dataAt + 4);
  const run = (index: number) => ({ first: u32(moov, stsc.dataAt + 8 + index * 12) - 1, perChunk: u32(moov, stsc.dataAt + 12 + index * 12) });

  const samples: Sample[] = [];
  let start = 0;
  for (let index = 0; index < runs && samples.length < count; index++) {
    const { first, perChunk } = run(index);
    const last = index + 1 < runs ? run(index + 1).first : chunks;
    for (let chunk = first; chunk < last && samples.length < count; chunk++) {
      let offset = chunkAt(chunk);
      for (let n = 0; n < perChunk && samples.length < count; n++) {
        const size = sizeOf(samples.length);
        const duration = durations[samples.length] ?? durations.at(-1) ?? 0;
        samples.push({ offset, size, start, duration });
        offset += size;
        start += duration;
      }
    }
  }
  return { timescale, samples, header: adtsOf(moov, stsd) };
}

/**
 * Cuts the sound of a whole MP4 file, read from its start, into pieces of AAC frames that decode on their own. The
 * header has to come before the sound, as it does in files made for streaming.
 */
export class Mp4FileSound {
  private pending: Uint8Array = new Uint8Array();
  /** Where `pending` begins in the file. */
  private at = 0;
  private track: Track | undefined;
  private next = 0;

  push(bytes: Uint8Array): SoundPiece[] {
    this.pending = join([this.pending, bytes]);
    if (!this.track && !this.readHeader()) return [];
    const { samples, timescale, header } = this.track!;
    const pieces: SoundPiece[] = [];
    const available = this.at + this.pending.length;
    for (;;) {
      let last = this.next;
      while (last < samples.length && samples[last]!.offset + samples[last]!.size <= available) {
        last++;
        if (samples[last - 1]!.start + samples[last - 1]!.duration - samples[this.next]!.start >= PIECE_SECONDS * timescale) break;
      }
      const isWhole = last > this.next && (last === samples.length || samples[last - 1]!.start + samples[last - 1]!.duration - samples[this.next]!.start >= PIECE_SECONDS * timescale);
      if (!isWhole) break;
      const frames = samples.slice(this.next, last);
      pieces.push({
        init: new Uint8Array(),
        bytes: join(frames.flatMap(({ offset, size }) => [Uint8Array.from(header(size)), this.pending.subarray(offset - this.at, offset - this.at + size)])),
        startSeconds: frames[0]!.start / timescale,
        endSeconds: (frames.at(-1)!.start + frames.at(-1)!.duration) / timescale,
      });
      this.next = last;
    }
    const keepFrom = Math.min(samples[this.next]?.offset ?? available, available);
    this.pending = this.pending.slice(keepFrom - this.at);
    this.at = keepFrom;
    return pieces;
  }

  /** Skips what comes before the header and reads it. False while it is not all there. */
  private readHeader(): boolean {
    for (let box = boxAt(this.pending, 0); box; box = boxAt(this.pending, 0)) {
      if (box.type === 'mdat') throw new Error('The sound of this MP4 file comes before its header.');
      if (box.end > this.pending.length) return false;
      if (box.type === 'moov') this.track = trackOf(this.pending.slice(0, box.end), { ...box });
      this.pending = this.pending.slice(box.end);
      this.at += box.end;
      if (this.track) return true;
    }
    return false;
  }
}
