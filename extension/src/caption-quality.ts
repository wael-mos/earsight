import { CONFIDENT } from './language-lock.ts';
import type { Transcription } from './transcriber.ts';
import { breaksOf } from './words.ts';

/** 'rejected' text was probably never said. 'garbled' means someone spoke but the words are unusable. */
export type Verdict = 'confident' | 'uncertain' | 'garbled' | 'rejected';

export const THRESHOLDS = {
  noSpeech: 0.6,
  noSpeechLogProbability: -1.0,
  uncertainLogProbability: -0.7,
  phantomNoSpeech: 0.3,
  wordsPerSecond: 8,
  // In songs, loops ran at 19 or more, up to the model's limit, and words that were really repeated at about 6 or less.
  loopTokensPerSecond: 10,
  repeats: 4,
  keptLength: 0.6,
  hintTokens: 5,
  inventedTokens: 20,
  inventedSeconds: 3,
  soundGain: 5,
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

export const normalize = (text: string): string => text.toLowerCase().replace(/^[\s\p{P}♪]+|[\s\p{P}♪]+$/gu, '');

/** True when a run of one to eight tokens repeats back to back, as in a decoder loop, but also in "No, no, no, no, no." */
export function isLooping(tokens: number[]): boolean {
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

/**
 * Whether a text is worth comparing with silence, see `isInvented`. The gain can never be higher than minus the log
 * probability after silence, so a short "Thank you." that was really said gains little too. Only music over the voice,
 * or a phrase far too long for so few words, tells the two apart.
 */
export const mayBeInvented = (tokens: number[], durationSeconds: number, underMusic = false): boolean =>
  tokens.length > 0 &&
  tokens.length <= THRESHOLDS.inventedTokens &&
  (underMusic || durationSeconds >= THRESHOLDS.inventedSeconds);

/** True when Whisper would write the text almost as readily in silence, so its sound is not where it comes from. */
export const isInvented = ({ soundGain }: Pick<Transcription, 'soundGain'>): boolean =>
  soundGain !== undefined && soundGain < THRESHOLDS.soundGain;

/**
 * The previous caption helps with punctuation but sometimes makes Whisper stumble, or copy a line it invented. Then it
 * is worth a try without.
 */
export const deservesRetry = (result: Transcription, durationSeconds: number, speed = 1): boolean =>
  repeatsItself(result.text) ||
  isLooping(result.tokens) ||
  isInvented(result) ||
  judge(result, durationSeconds, speed) === 'garbled';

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

/** After earlier phrases, Cohere sometimes begins with the mark that ends the sentence before. An ellipsis is meant. */
export const withoutStrayMark = (text: string): string => text.replace(/^(?:[\s,;:!?、。，！？]|\.(?!\.))+/u, '');

/**
 * The live words that a finished caption can fall back to. None when they are a text that turned out to be invented
 * once the phrase was finished. Short previews are not compared with silence, so they can show one.
 */
export const liveWords = ({ invented }: { invented: string[] }, previewText: string): string =>
  invented.includes(normalize(previewText)) ? '' : previewText;

/** Where each word of a text starts. */
function wordStarts(text: string): number[] {
  const breaks = breaksOf(text);
  return [0, ...breaks.map(({ next }) => next)].filter((start, i) => text.slice(start, breaks[i]?.end) !== '');
}

/** The live words up to a cut, by how much of their sound comes before it, because they have no times. */
export function wordsUntil(liveText: string, coverage: number): string {
  const starts = wordStarts(liveText);
  return liveText.slice(0, starts[Math.round(starts.length * coverage)]).trimEnd();
}

/** The live words that a caption cut from the start of the same phrase does not include yet. */
export function wordsAfter(captionText: string, liveText: string): string {
  const rest = wordStarts(liveText)[wordStarts(captionText).length];
  return rest === undefined ? '' : liveText.slice(rest).trim().replace(/\s+/g, ' ');
}

/** `speed` is how fast the player ran, because people then say more words per second. A loop is as fast as ever. */
export function judge(result: Transcription, durationSeconds: number, speed = 1): Verdict {
  const text = normalize(result.text);
  if (text === '' || isInvented(result)) return 'rejected';
  const { noSpeechProbability = 0, averageLogProbability, doubtBelow, tokens } = result;
  if (
    noSpeechProbability > THRESHOLDS.noSpeech &&
    averageLogProbability < THRESHOLDS.noSpeechLogProbability
  ) {
    return 'rejected';
  }
  const repeats = isLooping(tokens);
  const isTooFast =
    text.split(/\s+/).length / durationSeconds > THRESHOLDS.wordsPerSecond * Math.max(1, speed) ||
    (repeats && tokens.length / durationSeconds > THRESHOLDS.loopTokensPerSecond);
  const isOftenInvented = repeats || PHANTOMS.has(text);
  if ((isOftenInvented || isTooFast) && noSpeechProbability > THRESHOLDS.phantomNoSpeech) return 'rejected';
  if (isTooFast) return 'garbled';
  // Only Whisper gives this probability, and only Whisper invents them.
  if (isOftenInvented && result.noSpeechProbability !== undefined) return 'uncertain';
  return averageLogProbability < doubtBelow ? 'uncertain' : 'confident';
}

/**
 * Live words are shown up to a doubt that is the same for every model, because waiting for the end of the phrase would
 * cost seconds. Those their own model doubts are all dimmed.
 */
export const mayShowLive = (result: Transcription, durationSeconds: number, speed: number): boolean =>
  judge({ ...result, doubtBelow: THRESHOLDS.uncertainLogProbability }, durationSeconds, speed) === 'confident';
