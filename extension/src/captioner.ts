import { detectWith, transcribeWith, type LoadedModels } from './caption-models.ts';
import { deservesRetry, isUnusable, judge, nextHint, type Verdict } from './caption-quality.ts';
import { EarlierPhrases } from './earlier-phrases.ts';
import { LanguageLock, type LanguageGuess } from './language-lock.ts';
import type { CaptionPart, EngineSettings, SpeechSegment, VoiceTurn } from './messages.ts';
import type { MusicRemover } from './music-remover.ts';
import { SAMPLE_RATE } from './recent-audio.ts';
import type { Transcription } from './transcriber.ts';
import { splitCaption, timeSentences } from './voice-changes.ts';

type Sound = Pick<SpeechSegment, 'samples' | 'startSeconds' | 'durationSeconds'>;

export interface Written {
  /** The phrase as the model heard it. */
  segment: SpeechSegment;
  result: Transcription;
  verdict: Verdict;
  retried: boolean;
}

/** Writes the phrases of one sound in order, with what the earlier ones taught about its language and words. */
export class Captioner {
  private readonly lock: LanguageLock;
  private learned = new WeakSet<SpeechSegment>();
  private previousTokens: number[] = [];
  private readonly earlierPhrases = new EarlierPhrases();

  constructor(
    private readonly loaded: LoadedModels,
    private readonly musicRemover: MusicRemover,
    private readonly settings: EngineSettings,
    private readonly onLanguage: (language: string) => void = () => undefined,
  ) {
    this.lock = new LanguageLock(settings.language);
  }

  redetect(): void {
    this.lock.redetect();
    this.learned = new WeakSet();
    this.interrupt();
  }

  /** The next phrase does not follow the last one. */
  interrupt(): void {
    this.previousTokens = [];
    this.earlierPhrases.clear();
  }

  /** Can be called before the phrase is written, so that earlier phrases profit from it. */
  async learnLanguage(heard: SpeechSegment): Promise<void> {
    if (this.lock.current || this.learned.has(heard)) return;
    this.learned.add(heard);
    // As captured. With the music taken out, a few more sung phrases got the wrong language.
    this.lock.observe(await detectWith(this.loaded, heard.samples));
    if (this.lock.current) this.onLanguage(this.lock.current);
  }

  async write(heard: SpeechSegment): Promise<Written> {
    await this.learnLanguage(heard);
    const guess = this.settled() ?? this.lock.guess(new Map());
    const segment = await this.musicRemover.clean(heard);
    let result = await this.transcribe(segment, guess);
    const retried = this.previousTokens.length > 0 && deservesRetry(result, segment.durationSeconds);
    if (retried) {
      this.previousTokens = [];
      result = await this.transcribe(segment, guess);
    }
    const verdict = judge(result, segment.durationSeconds, result.doubtBelow);
    return { segment, result, verdict: heard.weak && verdict !== 'confident' ? 'rejected' : verdict, retried };
  }

  /** What `transcribe` needs for a phrase that is still being spoken, from which nothing is learned. */
  async prepare(heard: SpeechSegment, signal: AbortSignal): Promise<{ segment: SpeechSegment; guess: LanguageGuess }> {
    const guess = this.settled() ?? this.lock.guess(await detectWith(this.loaded, heard.samples));
    signal.throwIfAborted();
    const segment = await this.musicRemover.clean(heard);
    signal.throwIfAborted();
    return { segment, guess };
  }

  transcribe(phrase: Sound, guess: LanguageGuess, signal?: AbortSignal): Promise<Transcription> {
    return transcribeWith(this.loaded, this.settings.model, guess, {
      samples: phrase.samples,
      durationSeconds: phrase.durationSeconds,
      previousTokens: this.previousTokens,
      earlier: this.earlierPhrases.before(phrase, guess.language),
      ...(signal && { signal }),
    });
  }

  /** Finds who says which part. Must come before `remember`. */
  async split({ segment, result }: Written, turns: VoiceTurn[]): Promise<CaptionPart[]> {
    const listenUntil = async (seconds: number) => {
      const samples = segment.samples.subarray(0, Math.round(seconds * SAMPLE_RATE));
      const firstPart = { samples, startSeconds: segment.startSeconds, durationSeconds: seconds };
      return (await this.transcribe(firstPart, { language: result.language, probability: 1 })).text;
    };
    const segments = result.segments ?? (await timeSentences(result.text, turns, listenUntil));
    return splitCaption(segments, turns, segment.durationSeconds);
  }

  /** Lets the next phrases profit from this one. */
  remember({ segment, result }: Written, verdict: Verdict): void {
    this.previousTokens = nextHint(this.previousTokens, result, verdict);
    if (!isUnusable(verdict) && !result.givesHint) this.earlierPhrases.add(segment, result);
  }

  private settled(): LanguageGuess | undefined {
    return this.lock.current ? { language: this.lock.current, probability: 1 } : undefined;
  }
}
