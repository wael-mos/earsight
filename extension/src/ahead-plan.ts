import type { SoundPiece } from './webm-sound.ts';

const AHEAD_SECONDS = 30;
const TOLERANCE_SECONDS = 0.1;
/** About a quarter of an hour. */
const MAX_BYTES = 16 * 1024 * 1024;

/** A piece shorter than the tolerance does not follow itself. */
const follows = (next: SoundPiece, piece: SoundPiece) =>
  next.startSeconds > piece.startSeconds && Math.abs(next.startSeconds - piece.endSeconds) < TOLERANCE_SECONDS;

export interface PlannedPiece {
  piece: SoundPiece;
  /** Whether it follows the last planned piece. */
  continues: boolean;
  before: SoundPiece | undefined;
}

/** Decides which sound of one video to caption next, given what was downloaded and where the viewer is. */
export class AheadPlan {
  /** Where the viewer is. When too much is kept, the pieces furthest from here go first. */
  viewerSeconds = 0;
  /** In the order of the video. */
  private pieces: SoundPiece[] = [];
  private planned = new Set<SoundPiece>();
  private last: SoundPiece | undefined;
  private captionedUntil = -Infinity;

  add(piece: SoundPiece): void {
    const isCopy = (known: SoundPiece) =>
      known.startSeconds < piece.startSeconds + TOLERANCE_SECONDS &&
      known.endSeconds > piece.endSeconds - TOLERANCE_SECONDS;
    if (this.pieces.some(isCopy)) return;
    this.pieces.push(piece);
    this.pieces.sort((a, b) => a.startSeconds - b.startSeconds);
    let bytes = this.pieces.reduce((sum, known) => sum + known.bytes.length, 0);
    while (bytes > MAX_BYTES) {
      const behind = this.viewerSeconds - this.pieces[0]!.endSeconds;
      const ahead = this.pieces.at(-1)!.startSeconds - this.viewerSeconds;
      const furthest = (behind > ahead ? this.pieces.shift() : this.pieces.pop())!;
      this.planned.delete(furthest);
      bytes -= furthest.bytes.length;
    }
  }

  has(seconds: number): boolean {
    return this.pieceAt(seconds) !== undefined;
  }

  /** Where the sound that goes on from this position without a gap ends. */
  coveredUntil(seconds: number): number {
    let end = seconds;
    for (let piece = this.pieceAt(seconds); piece; piece = this.after(piece)) end = piece.endSeconds;
    return end;
  }

  next(seconds: number): PlannedPiece | undefined {
    let piece = this.pieceAt(seconds);
    while (piece && this.planned.has(piece)) piece = this.after(piece);
    if (!piece || piece.startSeconds > seconds + AHEAD_SECONDS) return undefined;
    const continues = this.last !== undefined && follows(piece, this.last);
    if (!continues) this.interrupt();
    this.planned.add(piece);
    this.last = piece;
    return { piece, continues, before: this.pieces.find((known) => follows(piece, known)) };
  }

  /** Whether the last piece of the video is planned. Only makes sense once the whole video has been downloaded. */
  get isAtEnd(): boolean {
    return this.last !== undefined && this.last === this.pieces.at(-1);
  }

  captioned(untilSeconds: number): void {
    this.captionedUntil = untilSeconds;
  }

  /** What was planned but not captioned yet is dropped by the engine, so it has to be planned again. */
  interrupt(): void {
    for (let piece = this.last; piece && piece.endSeconds > this.captionedUntil; piece = this.previous(piece)) {
      this.planned.delete(piece);
    }
    this.last = undefined;
    this.captionedUntil = -Infinity;
  }

  /** Captions were stopped, so everything has to be captioned again. */
  reset(): void {
    this.planned.clear();
    this.last = undefined;
    this.captionedUntil = -Infinity;
  }

  private pieceAt(seconds: number): SoundPiece | undefined {
    return this.pieces.find(
      ({ startSeconds, endSeconds }) => startSeconds <= seconds + TOLERANCE_SECONDS && seconds < endSeconds,
    );
  }

  private after(piece: SoundPiece): SoundPiece | undefined {
    return this.pieces.find((known) => follows(known, piece));
  }

  private previous(piece: SoundPiece): SoundPiece | undefined {
    return this.pieces.find((known) => this.planned.has(known) && follows(piece, known));
  }
}
