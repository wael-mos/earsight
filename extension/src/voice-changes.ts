import type { CaptionPart, VoiceTurn } from './messages.ts';
import type { TimedText } from './transcriber.ts';
import { wordsOf } from './words.ts';

// Tuned on labelled phone calls and debates.
const MIN_RUN_SECONDS = 0.3;
const MAX_DISTANCE_SECONDS = 0.6;
const MAX_DISTANCE_WORDS = 2;

// The model's classes are silence, voices 1 to 3 alone, then pairs of voices talking at once.
const LAST_SINGLE_VOICE = 3;

/** A stretch in which one of the model's voices has the turn. Its numbers only hold within one phrase. */
export interface Run {
  voice: number;
  startSeconds: number;
  endSeconds: number;
}

/** The likeliest class of every frame. `scores` holds one row of class scores per frame. */
export function likeliestClasses(scores: Float32Array, classes: number): number[] {
  return Array.from({ length: scores.length / classes }, (_, frame) => {
    const row = scores.subarray(frame * classes, (frame + 1) * classes);
    return row.indexOf(row.reduce((a, b) => Math.max(a, b), -Infinity));
  });
}

/** Who has the turn when. Frames with silence or two voices do not tell, so they are skipped. */
export function findRuns(frames: number[], durationSeconds: number): Run[] {
  const frameSeconds = durationSeconds / frames.length;
  const runs: { voice: number; start: number; end: number }[] = [];
  for (const [frame, voice] of frames.entries()) {
    if (voice < 1 || voice > LAST_SINGLE_VOICE) continue;
    const last = runs.at(-1);
    if (last?.voice === voice) last.end = frame + 1;
    else runs.push({ voice, start: frame, end: frame + 1 });
  }
  const turns: Run[] = [];
  for (const { voice, start, end } of runs) {
    if ((end - start) * frameSeconds < MIN_RUN_SECONDS) continue;
    const last = turns.at(-1);
    if (last?.voice === voice) last.endSeconds = end * frameSeconds;
    else turns.push({ voice, startSeconds: start * frameSeconds, endSeconds: end * frameSeconds });
  }
  return turns;
}

/** Everything one voice says alone in a phrase, joined together. */
export function audioOf(voice: number, samples: Float32Array, frames: number[]): Float32Array {
  const frameLength = samples.length / frames.length;
  return samples.filter((_, i) => frames[Math.min(frames.length - 1, Math.floor(i / frameLength))] === voice);
}

const SENTENCE_END = /[.!?…]+["»”)]*\s+|[。！？]+/gu;

/** How many words of the caption match best with what was heard of its first part. */
function wordsHeard(caption: string[], firstPart: string[]): number {
  let costs = caption.map((_, i) => i + 1);
  costs.unshift(0);
  for (const [row, heard] of firstPart.entries()) {
    const next = [row + 1];
    for (const [i, word] of caption.entries()) {
      next.push(Math.min(costs[i]! + (word === heard ? 0 : 1), costs[i + 1]! + 1, next[i]! + 1));
    }
    costs = next;
  }
  const best = Math.min(...costs);
  const extraWords = (count: number) => Math.abs(count - firstPart.length);
  return costs.reduce((found, cost, count) => {
    if (cost !== best) return found;
    return found < 0 || extraWords(count) < extraWords(found) ? count : found;
  }, -1);
}

/**
 * Finds when the sentences at voice changes start, for a model that gives no times. `listenUntil` captions the phrase
 * up to a moment, and the words found there show how far the caption had come. Only a sentence start within two words
 * of that place counts, because dashes inside a sentence were wrong twice as often.
 *
 * A live caption waits for this. When `enough` aborts, it gets the changes found so far.
 */
export async function timeSentences(
  text: string,
  turns: VoiceTurn[],
  listenUntil: (seconds: number) => Promise<string>,
  enough?: AbortSignal,
): Promise<TimedText[]> {
  const words = wordsOf(text);
  const sentences = [...text.matchAll(SENTENCE_END)]
    .map(({ index, 0: end }) => index + end.length)
    .filter((start) => start < text.length)
    .map((start) => ({ start, word: words.filter(({ index }) => index < start).length }));
  if (sentences.length === 0) return [];

  const times = new Map<number, number>();
  for (const { startSeconds } of turns.slice(1)) {
    let heardText: string;
    try {
      heardText = await listenUntil(startSeconds);
    } catch (error) {
      if (!enough?.aborted || error !== enough.reason) throw error;
      break;
    }
    const firstPart = wordsOf(heardText);
    const heard = wordsHeard(words.map(({ word }) => word), firstPart.map(({ word }) => word));
    const distance = ({ word }: { word: number }) => Math.abs(word - heard);
    const nearest = sentences.reduce((a, b) => (distance(b) < distance(a) ? b : a));
    if (distance(nearest) <= MAX_DISTANCE_WORDS) times.set(nearest.start, startSeconds);
  }
  const starts = [[0, 0] as const, ...[...times].sort(([a], [b]) => a - b)];
  return starts.map(([start, startSeconds], i) => ({ text: text.slice(start, starts[i + 1]?.[0]), startSeconds }));
}

/**
 * Splits a caption where another person starts. Only the start of a timed segment can be such a place, because
 * single words have no times. A change without a segment start nearby is left out.
 */
export function splitCaption(segments: TimedText[], turns: VoiceTurn[], durationSeconds: number): CaptionPart[] {
  const starts = new Map<number, number>();
  for (const [turn, { startSeconds: change }] of turns.entries()) {
    if (turn === 0) continue;
    let nearest = 0;
    let distance = MAX_DISTANCE_SECONDS;
    for (const [index, { startSeconds }] of segments.entries()) {
      if (index === 0 || Math.abs(startSeconds - change) > distance) continue;
      nearest = index;
      distance = Math.abs(startSeconds - change);
    }
    if (nearest > 0) starts.set(nearest, turn);
  }
  const textBefore = (index: number) => segments.slice(0, index).map(({ text }) => text).join('');
  const later = [...starts]
    .sort(([a], [b]) => a - b)
    .map(([index, turn]) => {
      const { text } = segments[index]!;
      const space = text.slice(0, text.length - text.trimStart().length);
      return { start: (textBefore(index) + space).trimStart().length, speaker: turns[turn]!.speaker };
    });
  const firstTurns = turns.slice(0, Math.min(turns.length, ...starts.values()));
  return [{ start: 0, speaker: mainSpeaker(firstTurns, turns[firstTurns.length]?.startSeconds ?? durationSeconds) }, ...later];
}

function mainSpeaker(turns: VoiceTurn[], endSeconds: number): number | undefined {
  const seconds = new Map<number | undefined, number>();
  for (const [i, { speaker, startSeconds }] of turns.entries()) {
    const length = (turns[i + 1]?.startSeconds ?? endSeconds) - startSeconds;
    seconds.set(speaker, (seconds.get(speaker) ?? 0) + length);
  }
  return [...seconds].sort(([, a], [, b]) => b - a)[0]?.[0];
}
