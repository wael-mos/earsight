import type { AheadPlan } from './ahead-plan.ts';
import type { FilePart } from './messages.ts';
import { Mp3FileSound } from './mp3-sound.ts';
import { Mp4FileSound } from './mp4-file-sound.ts';

const READ_AHEAD_SECONDS = 120;
/** A small first part, so that the first captions come soon. */
const FIRST_BYTES = 128 * 1024;
const NEXT_BYTES = 1024 * 1024;
/** A few seconds of sound. An MP3 is cut into pieces of this size, and captions start with a whole piece. */
const PIECE_BYTES = 64 * 1024;

function soundOf({ type, address }: FilePart): Mp3FileSound | Mp4FileSound {
  const { pathname } = new URL(address);
  if (/mpeg|mp3/.test(type) || /\.mp3$/i.test(pathname)) return new Mp3FileSound();
  if (/mp4|m4a|aac/.test(type) || /\.(m4a|mp4)$/i.test(pathname)) return new Mp4FileSound();
  throw new Error(`Sound files of type ${type || 'unknown'} cannot be read ahead.`);
}

/** Reads a plain sound file into the plan, a little ahead of the viewer. In order, as an MP3 has no times of its own. */
export class AheadFile {
  isComplete = false;
  private sound: Mp3FileSound | Mp4FileSound | undefined;
  private readBytes = 0;
  /** Where the last piece read starts. */
  private readSeconds = 0;
  private reading = false;

  constructor(
    private readonly plan: AheadPlan,
    private readonly readRange: (start: number, length: number) => Promise<FilePart>,
  ) {}

  /** Reads one more part if the viewer needs it, and returns whether it did. */
  async readOn(): Promise<boolean> {
    const { plan } = this;
    const { viewerSeconds } = plan;
    if (this.reading || plan.coveredUntil(viewerSeconds) >= viewerSeconds + READ_AHEAD_SECONDS) return false;
    // The viewer went back to a part that was dropped.
    if (!plan.has(viewerSeconds) && viewerSeconds < this.readSeconds) this.startOver();
    if (this.isComplete) return false;
    this.reading = true;
    const part = await this.readRange(this.readBytes, this.readBytes === 0 ? FIRST_BYTES : NEXT_BYTES);
    this.sound ??= soundOf(part);
    const bytes = Uint8Array.fromBase64(part.bytes);
    for (let at = 0; at < bytes.length; at += PIECE_BYTES) {
      for (const piece of this.sound.push(bytes.subarray(at, at + PIECE_BYTES))) {
        plan.add(piece);
        this.readSeconds = piece.startSeconds;
      }
    }
    this.readBytes += bytes.length;
    this.isComplete = part.isLast;
    this.reading = false;
    return true;
  }

  private startOver(): void {
    this.sound = undefined;
    this.readBytes = 0;
    this.readSeconds = 0;
    this.isComplete = false;
  }
}

/** How long the file is, as far as this answer tells. */
function sizeOf({ status, headers }: Response, start: number, length: number): number {
  const answered = Number(headers.get('content-length'));
  if (status !== 206) return answered;
  const range = headers.get('content-range');
  if (range) return Number(range.split('/')[1]);
  // Hidden when the extension may not enter the file's site and only that site's own rules let it read the file.
  return answered < length ? start + answered : Infinity;
}

/** Takes the part asked for out of the answer, which holds the whole file if the server knows no ranges. */
export async function partOf(response: Response, start: number, length: number): Promise<FilePart> {
  if (!response.ok) throw new Error(`The sound file answered ${response.status}.`);
  const reader = response.body!.getReader();
  try {
    const size = sizeOf(response, start, length);
    // Web radio, for example.
    if (!size) throw new Error('This sound has no end, so it is a live stream.');
    const bytes = new Uint8Array(Math.min(length, size - start));
    let at = response.status === 206 ? start : 0;
    let filled = 0;
    while (filled < bytes.length) {
      const { done, value } = await reader.read();
      if (done) break;
      const wanted = value.subarray(Math.max(0, start - at), Math.max(0, start + bytes.length - at));
      bytes.set(wanted, filled);
      filled += wanted.length;
      at += value.length;
    }
    if (filled === 0) throw new Error('The sound file ended too early.');
    return {
      bytes: bytes.subarray(0, filled).toBase64(),
      isLast: start + filled >= size,
      type: response.headers.get('content-type') ?? '',
      address: response.url,
    };
  } finally {
    await reader.cancel();
  }
}
