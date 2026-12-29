import type { LanguageProbabilities } from './language-lock.ts';

/** What came just before the phrase: its sound, and the tokens it was captioned with. */
export interface Earlier {
  samples: Float32Array;
  tokens: number[];
}

export interface TranscribeRequest {
  /** 16 kHz mono. */
  samples: Float32Array;
  durationSeconds: number;
  /** Whisper language code. */
  language: string;
  /** Tokens of the previous caption, used as context. */
  previousTokens: number[];
  /** Only Cohere uses it. */
  earlier?: Earlier | undefined;
  /** The sound goes on after the phrase, which was captioned like this. Only the words of the phrase are returned. Only Cohere uses it. */
  keepLike?: string;
  /** Music covers the voice. Whisper then invents lines more often. */
  underMusic?: boolean;
  /** Aborting makes `transcribe` reject with the abort reason as soon as it can. */
  signal?: AbortSignal;
}

/** A stretch of text with a start time, counted from the start of the phrase. */
export interface TimedText {
  text: string;
  startSeconds: number;
}

export interface Transcription {
  text: string;
  /** The same text in timed pieces, with the spaces between them. Undefined when the model gives no times. */
  segments: TimedText[] | undefined;
  tokens: number[];
  /** Whether these tokens can be the `previousTokens` of the next request. If not, they can be in its `earlier`. */
  givesHint: boolean;
  language: string;
  languageProbability: number;
  averageLogProbability: number;
  /** A finished caption with a lower `averageLogProbability` is probably wrong. Every model has its own scale. */
  doubtBelow: number;
  /** Undefined when the model does not tell. */
  noSpeechProbability: number | undefined;
  /**
   * How much likelier the text is after its sound than after silence, as a sum of log probabilities. Undefined when
   * that was not asked for or the model cannot tell.
   */
  soundGain?: number | undefined;
}

export interface LanguageDetector {
  detectLanguage(samples: Float32Array): Promise<LanguageProbabilities>;
}

export interface Transcriber {
  transcribe(request: TranscribeRequest): Promise<Transcription>;
  release(): Promise<void>;
}
