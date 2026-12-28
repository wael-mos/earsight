import { modelsFor } from './models.ts';

/** A language detected with less certainty than this is a guess. */
export const CONFIDENT = 0.6;
/** Raising certainty to this power makes one sure phrase outweigh many weak ones, which on singing lean to English. */
const SHARPNESS = 8;
const POINTS_TO_LOCK = 2;
const SHARE_TO_LOCK = 0.6;
/** Leaving a right language is worse than noticing a new one late, so only sure phrases in a row count. */
const SURE = 0.8;
const PHRASES_TO_SWITCH = 3;
/** In songs Whisper is often sure of a wrong language, but hears the right one again and again in the last few phrases. */
const RECENT = 8;
const ENOUGH = 6;
const HEARD = 0.1;
const TIMES_HEARD = 4;
const MEAN = 0.2;

/** How likely each language is, by Whisper language code. */
export type LanguageProbabilities = ReadonlyMap<string, number>;

export interface LanguageGuess {
  language: string;
  probability: number;
}

/** In automatic mode, adds up the evidence of all phrases and settles on one language once it is strong enough. */
export class LanguageLock {
  private points = new Map<string, number>();
  private locked: string | undefined;
  /** What was heard in the last phrases that were long enough. */
  private recent: LanguageProbabilities[] = [];
  /** The language that may have replaced the locked one, and how many phrases in a row were in it. */
  private rival = { language: '', phrases: 0 };

  constructor(private readonly chosen: string | undefined) {
    this.locked = chosen;
  }

  get current(): string | undefined {
    return this.locked;
  }

  get doubted(): boolean {
    return this.rival.phrases > 0;
  }

  /** The leading language with this phrase included, without remembering the phrase. */
  guess(heard: LanguageProbabilities): LanguageGuess {
    return this.leader(this.including(heard));
  }

  /** Remembers the phrase, which can lock the language. */
  observe(heard: LanguageProbabilities, isLong = true): LanguageGuess {
    if (isLong) this.recent = [...this.recent, heard].slice(-RECENT);
    this.points = this.including(heard);
    const leader = this.leader(this.points);
    const points = this.points.get(leader.language)!;
    const total = [...this.points.values()].reduce((sum, value) => sum + value, 0);
    if (points >= POINTS_TO_LOCK && points / total >= SHARE_TO_LOCK) this.locked ??= leader.language;
    this.locked ??= this.foreign();
    return leader;
  }

  /**
   * Compares a phrase with the locked language, and returns whether that made it switch. Cohere writes all its languages
   * whichever it is told, so only a language that another model writes counts.
   */
  recheck(heard: LanguageProbabilities): boolean {
    // Cleared while the phrase was listened to.
    if (!this.locked) return false;
    const [language, probability] = likeliest(heard);
    const isRival = probability >= SURE && writerOf(language) !== writerOf(this.locked);
    const before = language === this.rival.language ? this.rival.phrases : 0;
    this.rival = { language, phrases: isRival ? before + 1 : 0 };
    if (this.rival.phrases < PHRASES_TO_SWITCH) return false;
    this.locked = language;
    this.rival.phrases = 0;
    return true;
  }

  redetect(): void {
    this.points.clear();
    this.recent = [];
    this.locked = this.chosen;
    this.rival.phrases = 0;
  }

  /** The language Cohere does not write that was heard most in the last phrases, if that was often and clear enough. */
  private foreign(): string | undefined {
    if (this.recent.length < ENOUGH) return undefined;
    const sums = new Map<string, number>();
    for (const [language, probability] of this.recent.flatMap((heard) => [...heard])) {
      if (writerOf(language) !== 'cohere') sums.set(language, (sums.get(language) ?? 0) + probability);
    }
    if (sums.size === 0) return undefined;
    const [language, sum] = likeliest(sums);
    const times = this.recent.filter((heard) => (heard.get(language) ?? 0) >= HEARD).length;
    return sum / this.recent.length >= MEAN && times >= TIMES_HEARD ? language : undefined;
  }

  private including(heard: LanguageProbabilities): Map<string, number> {
    const points = new Map(this.points);
    for (const [language, probability] of heard) {
      points.set(language, (points.get(language) ?? 0) + probability ** SHARPNESS);
    }
    return points;
  }

  private leader(points: Map<string, number>): LanguageGuess {
    const [language, most] = likeliest(points);
    return { language, probability: Math.min(1, most ** (1 / SHARPNESS)) };
  }
}

const likeliest = (languages: LanguageProbabilities) => [...languages].reduce((a, b) => (b[1] > a[1] ? b : a));

export const writerOf = (language: string) => modelsFor('cohere', language)[0];
