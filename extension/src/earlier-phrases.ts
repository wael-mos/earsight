import type { SpeechSegment } from './messages.ts';
import { SAMPLE_RATE } from './recent-audio.ts';
import type { Earlier, Transcription } from './transcriber.ts';

const MAX_SECONDS = 20;
const MAX_PAUSE_SECONDS = 0.6;

type Sound = Pick<SpeechSegment, 'samples' | 'startSeconds' | 'durationSeconds'>;

/** Remembers the last captioned phrases. Sung words are far easier to make out together with the lines before them. */
export class EarlierPhrases {
  private phrases: (Sound & { tokens: number[] })[] = [];
  private language: string | undefined;

  /** The newest phrases that fit in 20 s together with this one, if they are in the same language. */
  before(phrase: Sound, language: string): Earlier | undefined {
    if (language !== this.language) return undefined;
    const parts: Float32Array[] = [];
    const tokens: number[] = [];
    let room = MAX_SECONDS * SAMPLE_RATE - phrase.samples.length;
    let next = phrase;
    for (const earlier of this.phrases.toReversed()) {
      const pause = next.startSeconds - earlier.startSeconds - earlier.durationSeconds;
      const silence = new Float32Array(Math.round(Math.min(MAX_PAUSE_SECONDS, Math.max(0, pause)) * SAMPLE_RATE));
      room -= earlier.samples.length + silence.length;
      if (room < 0) break;
      parts.unshift(earlier.samples, silence);
      tokens.unshift(...earlier.tokens);
      next = earlier;
    }
    return parts.length > 0 ? { samples: join(parts), tokens } : undefined;
  }

  add({ samples, startSeconds, durationSeconds }: Sound, { language, tokens }: Transcription): void {
    if (language !== this.language) this.clear();
    this.language = language;
    this.phrases.push({ samples, startSeconds, durationSeconds, tokens });
    let seconds = this.phrases.reduce((sum, phrase) => sum + phrase.durationSeconds, 0);
    while (seconds > MAX_SECONDS) seconds -= this.phrases.shift()!.durationSeconds;
  }

  clear(): void {
    this.phrases = [];
    this.language = undefined;
  }
}

export function join(parts: Float32Array[]): Float32Array {
  const joined = new Float32Array(parts.reduce((length, part) => length + part.length, 0));
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.length;
  }
  return joined;
}
