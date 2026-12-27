/** Chinese and Japanese characters, as the inside of a character class. */
export const HAN_AND_KANA = String.raw`\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー`;

const UNSPACED = String.raw`[${HAN_AND_KANA}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}、。，！？：；」』）】]`;
const HAS_UNSPACED = new RegExp(UNSPACED, 'u');
const ENDS_UNSPACED = new RegExp(String.raw`${UNSPACED}$`, 'u');
const STARTS_UNSPACED = new RegExp(String.raw`^${UNSPACED}`, 'u');
// Closing punctuation and repeat marks such as 々 stay with the word before them, opening brackets with the one after.
const STAYS_WITH_LAST = /^[\s\p{Pe}\p{Pf}\p{Po}\p{Pd}\p{Lm}]/u;
const STAYS_WITH_NEXT = /[\s\p{Ps}\p{Pi}"']$/u;

const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });

export const wordsOf = (text: string) =>
  [...segmenter.segment(text)]
    .filter(({ isWordLike }) => isWordLike)
    .map(({ segment, index }) => ({ word: segment.toLowerCase(), index }));

/** Where a text may be cut: at spaces, and between words in scripts without them. `next` is where it goes on after the space. */
export function breaksOf(text: string): { end: number; next: number }[] {
  const breaks = [...text.matchAll(/\s+/g)].map(({ index, 0: gap }) => ({ end: index, next: index + gap.length }));
  if (!HAS_UNSPACED.test(text)) return breaks;
  let last = '';
  for (const { segment, index } of segmenter.segment(text)) {
    const unspaced = ENDS_UNSPACED.test(last) || STARTS_UNSPACED.test(segment);
    if (index > 0 && unspaced && !STAYS_WITH_NEXT.test(last) && !STAYS_WITH_LAST.test(segment)) {
      breaks.push({ end: index, next: index });
    }
    last = segment;
  }
  return breaks.sort((a, b) => a.end - b.end);
}
