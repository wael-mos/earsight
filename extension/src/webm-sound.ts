const EBML = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const CLUSTER = 0x1f43b675;
const TIMESTAMP = 0xe7;
const SIMPLE_BLOCK = 0xa3;
const BLOCK_GROUP = 0xa0;
const BLOCK = 0xa1;
const PACKET_SECONDS = 0.02;

export interface SoundPiece {
  /** What a decoder needs before the first piece. */
  init: Uint8Array;
  bytes: Uint8Array;
  startSeconds: number;
  endSeconds: number;
}

interface Element {
  id: number;
  dataAt: number;
  /** Infinity when the file does not tell. */
  end: number;
}

function number(bytes: Uint8Array, at: number, length: number): number {
  return bytes.subarray(at, at + length).reduce((value, byte) => value * 256 + byte, 0);
}

/** Reads a number that tells its own length with its leading zeros. Undefined when the bytes end before it does. */
function variable(bytes: Uint8Array, at: number, keepMarker: boolean): { value: number; length: number } | undefined {
  if (at >= bytes.length) return undefined;
  const length = Math.clz32(bytes[at]!) - 23;
  if (length > 8) throw new Error('This is not WebM.');
  if (at + length > bytes.length) return undefined;
  const value = number(bytes, at, length);
  const marker = 2 ** (7 * length);
  if (keepMarker) return { value, length };
  return { value: value - marker === marker - 1 ? Infinity : value - marker, length };
}

function elementAt(bytes: Uint8Array, at: number): Element | undefined {
  const id = variable(bytes, at, true);
  const size = id && variable(bytes, at + id.length, false);
  if (!size) return undefined;
  const dataAt = at + id.length + size.length;
  return { id: id.value, dataAt, end: dataAt + size.value };
}

function* children(bytes: Uint8Array, at: number, end: number): Generator<Element> {
  for (let element = elementAt(bytes, at); element; element = elementAt(bytes, element.end)) {
    yield element;
    if (element.end >= end) return;
  }
}

function timesOf(cluster: Uint8Array, dataAt: number): { startSeconds: number; endSeconds: number } {
  let start = 0;
  let last = 0;
  const readBlock = ({ dataAt }: Element) => {
    const track = variable(cluster, dataAt, false)!;
    last = number(cluster, dataAt + track.length, 2);
  };
  for (const element of children(cluster, dataAt, cluster.length)) {
    if (element.id === TIMESTAMP) start = number(cluster, element.dataAt, element.end - element.dataAt);
    else if (element.id === SIMPLE_BLOCK) readBlock(element);
    else if (element.id === BLOCK_GROUP) {
      for (const child of children(cluster, element.dataAt, element.end)) if (child.id === BLOCK) readBlock(child);
    }
  }
  // Times are in milliseconds, which is what every WebM file with Opus in it uses.
  return { startSeconds: start / 1000, endSeconds: (start + last) / 1000 + PACKET_SECONDS };
}

function join(parts: Uint8Array[]): Uint8Array {
  const joined = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.length;
  }
  return joined;
}

/** Cuts a WebM file, which arrives in parts of any size, into pieces that can be decoded on their own. */
export class WebmSound {
  private pending: Uint8Array = new Uint8Array();
  private header: Uint8Array[] = [];
  private headerIsComplete = false;

  push(bytes: Uint8Array): SoundPiece[] {
    this.pending = join([this.pending, bytes]);
    const pieces: SoundPiece[] = [];
    for (let element = elementAt(this.pending, 0); element; element = elementAt(this.pending, 0)) {
      const { id, dataAt } = element;
      // A segment holds everything that follows, so it is entered instead of read.
      const end = id === SEGMENT ? dataAt : element.end;
      if (end === Infinity) throw new Error('This WebM file does not tell how long its pieces are.');
      if (this.pending.length < end) break;
      const whole = this.pending.slice(0, end);
      this.pending = this.pending.slice(end);
      if (id === EBML) {
        this.header = [];
        this.headerIsComplete = false;
      }
      if (id === CLUSTER) {
        this.headerIsComplete = true;
        pieces.push({ init: join(this.header), bytes: whole, ...timesOf(whole, dataAt) });
      } else if (!this.headerIsComplete) {
        this.header.push(whole);
      }
    }
    return pieces;
  }

  /** The rest of an unfinished piece will not come. */
  abort(): void {
    this.pending = new Uint8Array();
  }
}
