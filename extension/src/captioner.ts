import { detectWith, transcribeWith, type Captioned, type LoadedModels } from './caption-models.ts';
import {
  deservesRetry,
  isInvented,
  isLooping,
  isUnusable,
  judge,
  nextHint,
  normalize,
  type Verdict,
} from './caption-quality.ts';
import { EarlierPhrases, join, type Sound } from './earlier-phrases.ts';
import { LanguageLock, type LanguageGuess } from './language-lock.ts';
import { soundAfter } from './later-sound.ts';
import type { CaptionPart, EngineSettings, SpeechSegment, VoiceTurn } from './messages.ts';
import type { MusicRemover } from './music-remover.ts';
import { SAMPLE_RATE } from './recent-audio.ts';
import type { Transcription } from './transcriber.ts';
import { splitCaption, timeSentences } from './voice-changes.ts';

/** How often the language is checked once it is known. Every check takes a pass of Whisper's encoder. */
const CHECK_EVERY_SECONDS = 10;
/** Shorter phrases often get a wrong language. */
const MIN_CHECK_SECONDS = 2;

export interface Written {
  /** The phrase as the model heard it. */
  segment: SpeechSegment;
  result: Captioned;
  verdict: Verdict;
  retried: boolean;
  /** What Whisper invented for the phrase, normalised, also when a second try replaced it. Live words can be the same. */
  invented: string[];
  /** The language was settled since the last phrase, so the lines before may be in another one. */
  languageFound: boolean;
}

/** Whether music covers the voice in a phrase as it was heard. */
export const isUnderMusic = (heard: SpeechSegment): boolean => heard.withMusic !== undefined;

/** Writes the phrases of one sound in order, with what the earlier ones taught about its language and words. */
export class Captioner {
  /** How fast the player runs. Sound that is read ahead always has normal speed. */
  speed = 1;
  private readonly lock: LanguageLock;
  private learned = new WeakSet<SpeechSegment>();
  private languageFound = false;
  private checkedAt = -Infinity;
  private readonly cleaned = new WeakMap<SpeechSegment, Promise<SpeechSegment>>();
  private previousTokens: number[] = [];
  private readonly earlierPhrases = new EarlierPhrases();

  constructor(
    private readonly loaded: LoadedModels,
    private readonly musicRemover: Pick<MusicRemover, 'clean'>,
    private readonly settings: EngineSettings,
    private readonly onLanguage: (language: string) => void = () => undefined,
  ) {
    this.lock = new LanguageLock(settings.language);
  }

  redetect(): void {
    this.lock.redetect();
    this.learned = new WeakSet();
    this.languageFound = false;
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
    this.lock.observe(await detectWith(this.loaded, heard.samples), heard.durationSeconds >= MIN_CHECK_SECONDS);
    if (!this.lock.current) return;
    this.languageFound = true;
    this.onLanguage(this.lock.current);
  }

  /**
   * Notices when the speech goes on in a language that another model writes. Not part of `learnLanguage`, which can be
   * called for later phrases first and would switch too early.
   */
  private async noticeChange(heard: SpeechSegment): Promise<void> {
    const { model, language } = this.settings;
    if (model !== 'cohere' || language || !this.lock.current || heard.durationSeconds < MIN_CHECK_SECONDS) return;
    // After a skip the times can also go back.
    const isDue = Math.abs(heard.startSeconds - this.checkedAt) >= CHECK_EVERY_SECONDS;
    if (!isDue && !this.lock.doubted) return;
    this.checkedAt = heard.startSeconds;
    if (!this.lock.recheck(await detectWith(this.loaded, heard.samples))) return;
    this.interrupt();
    this.onLanguage(this.lock.current);
  }

  /** Takes the music out once, however often it is asked, because the music remover takes the sound away. */
  clean(heard: SpeechSegment): Promise<SpeechSegment> {
    let segment = this.cleaned.get(heard);
    if (!segment) {
      segment = this.musicRemover.clean(heard);
      this.cleaned.set(heard, segment);
    }
    return segment;
  }

  async write(heard: SpeechSegment): Promise<Written> {
    // Before learning, because the viewer can ask to detect the language again during the check.
    await this.noticeChange(heard);
    await this.learnLanguage(heard);
    const guess = this.settled() ?? this.lock.guess(new Map());
    const segment = await this.clean(heard);
    const underMusic = isUnderMusic(heard);
    let result = await this.transcribe(segment, guess, undefined, underMusic);
    const tries = [result];
    const retried = this.previousTokens.length > 0 && deservesRetry(result, segment.durationSeconds, this.speed);
    if (retried) {
      this.previousTokens = [];
      result = await this.transcribe(segment, guess, undefined, underMusic);
      tries.push(result);
    }
    const invented = tries.filter(isInvented).map(({ text }) => normalize(text));
    const { languageFound } = this;
    this.languageFound = false;
    return { segment, result, verdict: this.judge(segment, result), retried, invented, languageFound };
  }

  /**
   * Writes a phrase again with the sound of the phrases after it, which makes its words clearer, and after the words
   * that the ones before it have by now. Undefined when that gives nothing usable. Can come after `remember`.
   */
  async improve(written: Written, following: SpeechSegment[], signal?: AbortSignal): Promise<Written | undefined> {
    const { segment, result, verdict } = written;
    // Only Cohere can tell which words belong to the phrase.
    if (isUnusable(verdict) || result.model !== 'cohere') return undefined;
    const later = await soundAfter(segment, following, (phrase) => this.clean(phrase));
    if (!later) return undefined;
    // The encoder cannot be stopped once it runs.
    signal?.throwIfAborted();
    // A first version without any was missing them, or came out unusable after them.
    const earlier = result.earlier && (this.earlierPhrases.before(segment, result.language) ?? result.earlier);
    const again = await this.loaded.cohere!.transcribe({
      samples: join([segment.samples, later]),
      durationSeconds: segment.durationSeconds + later.length / SAMPLE_RATE,
      language: result.language,
      previousTokens: [],
      earlier,
      keepLike: result.text,
      ...(signal && { signal }),
    });
    const improved = { ...result, ...again, languageProbability: result.languageProbability, earlier };
    const newVerdict = this.judge(segment, improved);
    // Repeated words may be invented after earlier phrases, and there is no second try here.
    if (isUnusable(newVerdict) || isLooping(improved.tokens)) return undefined;
    return { ...written, result: improved, verdict: newVerdict };
  }

  /**
   * Writes a phrase again in the language that was found since. It is written alone, because what is known of other
   * phrases belongs to a later place, and nothing is learned from it.
   */
  async again(heard: SpeechSegment, signal: AbortSignal): Promise<Written> {
    const segment = await this.clean(heard);
    // The viewer can ask to detect the language again meanwhile, and then none is settled.
    signal.throwIfAborted();
    const result = await transcribeWith(this.loaded, this.settings.model, this.settled()!, {
      samples: segment.samples,
      durationSeconds: segment.durationSeconds,
      previousTokens: [],
      underMusic: isUnderMusic(heard),
      speed: this.speed,
      signal,
    });
    return { segment, result, verdict: this.judge(segment, result), retried: false, invented: [], languageFound: false };
  }

  /** What `transcribe` needs for a phrase that is still being spoken, from which nothing is learned. */
  async prepare(heard: SpeechSegment, signal: AbortSignal): Promise<{ segment: SpeechSegment; guess: LanguageGuess }> {
    const guess = this.settled() ?? this.lock.guess(await detectWith(this.loaded, heard.samples));
    signal.throwIfAborted();
    const segment = await this.musicRemover.clean(heard);
    signal.throwIfAborted();
    return { segment, guess };
  }

  /** `underMusic` is about the phrase as it was heard, because taking the music out leaves no sign of it. */
  transcribe(phrase: Sound, guess: LanguageGuess, signal?: AbortSignal, underMusic = false): Promise<Captioned> {
    return transcribeWith(this.loaded, this.settings.model, guess, {
      samples: phrase.samples,
      durationSeconds: phrase.durationSeconds,
      previousTokens: this.previousTokens,
      earlier: this.earlierPhrases.before(phrase, guess.language),
      underMusic,
      speed: this.speed,
      ...(signal && { signal }),
    });
  }

  /**
   * Finds who says which part. For a first version it must come before `remember`, which changes the hint for Whisper.
   * Aborting makes it reject, but a live caption then gets the parts found so far.
   */
  async split({ segment, result }: Written, turns: VoiceTurn[], signal?: AbortSignal, live = false): Promise<CaptionPart[]> {
    const listenUntil = async (seconds: number) => {
      signal?.throwIfAborted();
      const samples = segment.samples.subarray(0, Math.round(seconds * SAMPLE_RATE));
      const firstPart = { samples, startSeconds: segment.startSeconds, durationSeconds: seconds };
      return (await this.transcribe(firstPart, { language: result.language, probability: 1 }, signal)).text;
    };
    const segments = result.segments ?? (await timeSentences(result.text, turns, listenUntil, live ? signal : undefined));
    return splitCaption(segments, turns, segment.durationSeconds);
  }

  /** Lets the next phrases profit from this one. */
  remember({ segment, result }: Written, verdict: Verdict): void {
    this.previousTokens = nextHint(this.previousTokens, result, verdict);
    // After repeated words, Cohere tends to repeat them again.
    if (!isUnusable(verdict) && !result.givesHint && !isLooping(result.tokens)) this.earlierPhrases.add(segment, result);
  }

  /** Lets the phrases after this one profit from what `improve` gave. */
  correct({ segment, result }: Written): void {
    this.earlierPhrases.replace(segment, result.tokens);
  }

  private judge(segment: SpeechSegment, result: Transcription): Verdict {
    const verdict = judge(result, segment.durationSeconds, this.speed);
    return segment.weak && verdict !== 'confident' ? 'rejected' : verdict;
  }

  private settled(): LanguageGuess | undefined {
    return this.lock.current ? { language: this.lock.current, probability: 1 } : undefined;
  }
}
