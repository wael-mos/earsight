import { CONFIDENT } from './language-lock.ts';
import type { Transcription } from './transcriber.ts';

/** 'rejected' text was probably never said. 'garbled' means someone spoke but the words are unusable. */
export type Verdict = 'confident' | 'uncertain' | 'garbled' | 'rejected';

export const THRESHOLDS = {
  noSpeech: 0.6,
  noSpeechLogProbability: -1.0,
  uncertainLogProbability: -0.7,
  phantomNoSpeech: 0.3,
  wordsPerSecond: 8,
  repeats: 4,
  keptLength: 0.6,
  hintTokens: 5,
};

// Phrases Whisper tends to invent over music or silence. They can also be real, so they need a second sign.
const PHANTOMS = new Set([
  'thank you',
  'thanks for watching',
  'thank you for watching',
  'please subscribe',
  'you',
  'merci',
  "merci d'avoir regardé cette vidéo",
  "sous-titres réalisés par la communauté d'amara.org",
  "sous-titrage société radio-canada",
  'gracias por ver el video',
  'suscríbete al canal',
  'suscríbete',
  "subtítulos realizados por la comunidad de amara.org",
  'ご視聴ありがとうございました',
]);

const normalize = (text: string) => text.toLowerCase().replace(/^[\s\p{P}♪]+|[\s\p{P}♪]+$/gu, '');

/** True when a run of one to eight tokens repeats back to back, the usual shape of a decoder loop. */
function isLooping(tokens: number[]): boolean {
  for (let size = 1; size <= 8; size++) {
    let matching = 0;
    for (let i = size; i < tokens.length; i++) {
      matching = tokens[i] === tokens[i - size] ? matching + 1 : 0;
      if (matching >= size * (THRESHOLDS.repeats - 1) && matching >= 6) return true;
    }
  }
  return false;
}

/**
 * True when a new text is much shorter than the one already shown for the same phrase. Now and then a single
 * Whisper pass stops early or answers with a stock phrase, although earlier passes recognised the words.
 * `coverage` is how much of the shown text's audio the new text covers, when it covers less.
 */
export function losesWords(newText: string, shownText: string, coverage = 1): boolean {
  const expected = normalize(shownText).length * Math.min(1, coverage);
  return normalize(newText).length < expected * THRESHOLDS.keptLength;
}

/** True when three or more words are said twice in a row, at most one word apart ("to attack him, and to attack him"). */
export function repeatsItself(text: string): boolean {
  const words = normalize(text).split(/[\s\p{P}]+/u);
  for (let size = 3; size <= words.length / 2; size++) {
    for (const gap of [0, 1]) {
      for (let start = 0; start + 2 * size + gap <= words.length; start++) {
        const second = start + size + gap;
        if (words.slice(start, start + size).every((word, i) => word === words[second + i])) return true;
      }
    }
  }
  return false;
}

/** The previous caption helps with punctuation but sometimes makes Whisper stumble. Then it is worth a try without. */
export const deservesRetry = (result: Transcription, durationSeconds: number): boolean =>
  repeatsItself(result.text) || judge(result, durationSeconds) === 'garbled';

/**
 * The tokens to give Whisper as a hint for the next phrase. A tiny caption such as "2." keeps the earlier hint,
 * because Whisper tends to copy it in place of the next sentence, or to stumble and repeat words. A caption in a
 * guessed language gives no hint, because one in the wrong language garbles the next caption too.
 */
export function nextHint(currentHint: number[], { tokens, givesHint, languageProbability }: Transcription, verdict: Verdict): number[] {
  if (!givesHint || verdict !== 'confident' || languageProbability < CONFIDENT) return [];
  return tokens.length < THRESHOLDS.hintTokens ? currentHint : tokens;
}

export const isUnusable = (verdict: Verdict): boolean => verdict === 'rejected' || verdict === 'garbled';

/** The live words that a caption cut from the start of the same phrase does not include yet. */
export function wordsAfter(captionText: string, liveText: string): string {
  const words = (text: string) => text.split(/\s+/).filter(Boolean);
  return words(liveText).slice(words(captionText).length).join(' ');
}

export function judge(
  result: Transcription,
  durationSeconds: number,
  doubtBelow = THRESHOLDS.uncertainLogProbability,
): Verdict {
  const text = normalize(result.text);
  if (text === '') return 'rejected';
  const { noSpeechProbability = 0, averageLogProbability } = result;
  if (
    noSpeechProbability > THRESHOLDS.noSpeech &&
    averageLogProbability < THRESHOLDS.noSpeechLogProbability
  ) {
    return 'rejected';
  }
  if (isLooping(result.tokens) || text.split(/\s+/).length / durationSeconds > THRESHOLDS.wordsPerSecond) {
    return noSpeechProbability > THRESHOLDS.phantomNoSpeech ? 'rejected' : 'garbled';
  }
  if (result.noSpeechProbability !== undefined && PHANTOMS.has(text)) return noSpeechProbability > THRESHOLDS.phantomNoSpeech ? 'rejected' : 'uncertain';
  return averageLogProbability < doubtBelow ? 'uncertain' : 'confident';
}
