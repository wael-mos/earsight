import { gapBetween, join, pauseBetween, type Sound } from './earlier-phrases.ts';
import type { SpeechSegment } from './messages.ts';
import { SAMPLE_RATE } from './recent-audio.ts';

const LATER_SECONDS = 4;
const MAX_GAP_SECONDS = 2;

/**
 * Up to 4 s of the phrases after this one, starting with the pause before them. Weak ones are left out.
 * `clean` takes the music out of a phrase, and is only called for those that are used.
 */
export async function soundAfter(
  phrase: Sound,
  following: SpeechSegment[],
  clean: (phrase: SpeechSegment) => Promise<Sound>,
): Promise<Float32Array | undefined> {
  const parts: Float32Array[] = [];
  let room = LATER_SECONDS * SAMPLE_RATE;
  let last = phrase;
  for (const next of following) {
    if (next.weak) continue;
    if (gapBetween(last, next) > MAX_GAP_SECONDS) break;
    const pause = pauseBetween(last, next);
    room -= pause.length;
    if (room <= 0) break;
    const { samples } = await clean(next);
    parts.push(pause, samples.subarray(0, room));
    room -= samples.length;
    if (room <= 0) break;
    last = next;
  }
  return parts.length > 0 ? join(parts) : undefined;
}

const UNSPACED = String.raw`[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]`;
/** Chinese and Japanese put no spaces between words, so there every character counts as a word. */
const WORD = new RegExp(String.raw`${UNSPACED}|(?:(?!${UNSPACED})[\p{L}\p{M}\p{N}])+(?:['’](?:(?!${UNSPACED})[\p{L}\p{M}\p{N}])+)*`, 'gu');
const ENDS_WORD = new RegExp(String.raw`(?:\s|${UNSPACED})$`, 'u');
const STARTS_WORD = new RegExp(String.raw`^(?:\s|${UNSPACED})`, 'u');

const wordsOf = (text: string) =>
  [...text.matchAll(WORD)].map(({ 0: word, index }) => ({
    word: word.normalize('NFC').toLowerCase().replaceAll('’', "'"),
    end: index + word.length,
  }));

/** How many of the tokens say what `like` says: the cut between words with the fewest word edits, the longest if several are as good. */
export function cutLike(tokens: number[], detokenize: (tokens: number[]) => string, like: string): number {
  const text = detokenize(tokens);
  const words = wordsOf(text);
  const wanted = wordsOf(like).map(({ word }) => word);
  let row = Array.from({ length: wanted.length + 1 }, (_, i) => i);
  /** The word edits between `like` and the first words, by their number. */
  const edits = [row.at(-1)!];
  for (const [i, { word }] of words.entries()) {
    const next = [i + 1];
    for (const [j, other] of wanted.entries()) {
      next.push(Math.min(row[j + 1]! + 1, next[j]! + 1, row[j]! + (word === other ? 0 : 1)));
    }
    row = next;
    edits.push(row.at(-1)!);
  }

  let best = 0;
  let fewest = edits[0]!;
  let kept = 0;
  for (let count = 1; count <= tokens.length; count++) {
    const start = detokenize(tokens.slice(0, count));
    // A character can be spread over several tokens.
    if (!text.startsWith(start)) continue;
    const rest = text.slice(start.length);
    if (rest !== '' && !ENDS_WORD.test(start) && !STARTS_WORD.test(rest)) continue;
    while (kept < words.length && words[kept]!.end <= start.length) kept++;
    if (edits[kept]! <= fewest) {
      best = count;
      fewest = edits[kept]!;
    }
  }
  return best;
}
