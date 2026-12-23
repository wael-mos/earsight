/** A language detected with less certainty than this is a guess. */
export const CONFIDENT = 0.6;
/** Raising certainty to this power makes one sure phrase outweigh many weak ones, which on singing lean to English. */
const SHARPNESS = 8;
const POINTS_TO_LOCK = 2;
const SHARE_TO_LOCK = 0.6;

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

  constructor(private readonly chosen: string | undefined) {
    this.locked = chosen;
  }

  get current(): string | undefined {
    return this.locked;
  }

  /** The leading language with this phrase included, without remembering the phrase. */
  guess(heard: LanguageProbabilities): LanguageGuess {
    return this.leader(this.including(heard));
  }

  /** Remembers the phrase, which can lock the language. */
  observe(heard: LanguageProbabilities): LanguageGuess {
    this.points = this.including(heard);
    const leader = this.leader(this.points);
    const points = this.points.get(leader.language)!;
    const total = [...this.points.values()].reduce((sum, value) => sum + value, 0);
    if (points >= POINTS_TO_LOCK && points / total >= SHARE_TO_LOCK) this.locked ??= leader.language;
    return leader;
  }

  redetect(): void {
    this.points.clear();
    this.locked = this.chosen;
  }

  private including(heard: LanguageProbabilities): Map<string, number> {
    const points = new Map(this.points);
    for (const [language, probability] of heard) {
      points.set(language, (points.get(language) ?? 0) + probability ** SHARPNESS);
    }
    return points;
  }

  private leader(points: Map<string, number>): LanguageGuess {
    const [language, most] = [...points].reduce((a, b) => (b[1] > a[1] ? b : a));
    return { language, probability: Math.min(1, most ** (1 / SHARPNESS)) };
  }
}
