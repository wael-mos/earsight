import { describe, expect, test } from 'bun:test';
import { Captioner } from './captioner.ts';
import { LanguageLock } from './language-lock.ts';
import type { EngineSettings, SpeechSegment } from './messages.ts';
import type { TranscribeRequest, Transcription } from './transcriber.ts';

/** When a phrase starts, how long it is, and what Whisper hears in it. */
type Heard = [startSeconds: number, durationSeconds: number, reading: Record<string, number>];

/** What Whisper large-v3-turbo gave for three recordings of read sentences, less the unlikely languages. */
const ENGLISH: Heard[] = [
  [1.89, 5.09, { en: 1 }],
  [9.25, 6.27, { en: 1 }],
  [15.52, 4.1, { en: 1 }],
  [19.62, 4.93, { en: 1 }],
  [27.46, 7.3, { en: 1 }],
  [36.45, 4.13, { en: 0.982, es: 0.003, id: 0.002 }],
  [42.46, 3.55, { en: 1 }],
  [48.13, 4.83, { en: 0.998, es: 0.001 }],
];
const RUSSIAN: Heard[] = [
  [1.47, 4.35, { ru: 0.996, en: 0.003 }],
  [7.9, 3.55, { ru: 0.951, en: 0.042, uk: 0.001 }],
  [11.46, 2.85, { ru: 0.975, en: 0.015, uk: 0.006 }],
  [14.3, 6.37, { ru: 0.998, en: 0.002 }],
  [20.67, 2.72, { ru: 0.393, de: 0.341, en: 0.066 }],
  [26.24, 7.97, { ru: 1 }],
  [36.1, 4.8, { ru: 1 }],
  [40.9, 5.25, { ru: 0.999 }],
  [48.22, 4.67, { ru: 0.999, en: 0.001 }],
];
const MORE_ENGLISH: Heard[] = [
  [1.63, 6.43, { en: 0.996, es: 0.001 }],
  [10.66, 4.35, { en: 1 }],
  [15.01, 1.66, { en: 0.872, tr: 0.04, ru: 0.014 }],
  [19.2, 4.1, { en: 1 }],
  [23.3, 5.25, { en: 0.999 }],
  [31.94, 4.54, { en: 0.999 }],
];

const later = (heard: Heard[], seconds: number) => heard.map(([start, ...rest]): Heard => [start + seconds, ...rest]);

/** Captions phrases with models that write their own name. `onCheck` runs while Whisper listens for the language. */
const caption = async (heard: Heard[], settings: EngineSettings = { model: 'cohere' }, onCheck?: (captioner: Captioner, start: number) => void) => {
  const readings = new Map<Float32Array, Heard>();
  const checked: number[] = [];
  const languages: string[] = [];
  /** When the phrases start with which the language was found. */
  const found: number[] = [];
  const written: { by: string; language: string; hints: number }[] = [];
  const model = (by: string, givesHint: boolean) => ({
    transcribe: async ({ language, previousTokens, earlier }: TranscribeRequest): Promise<Transcription> => {
      written.push({ by, language, hints: previousTokens.length + (earlier?.tokens.length ?? 0) });
      return {
        text: by,
        segments: undefined,
        tokens: [1, 2, 3, 4, 5],
        givesHint,
        language,
        languageProbability: 1,
        averageLogProbability: -0.1,
        doubtBelow: -0.7,
        noSpeechProbability: undefined,
      };
    },
    release: async () => undefined,
    detectLanguage: async (samples: Float32Array) => {
      const [start, , reading] = readings.get(samples)!;
      checked.push(start);
      onCheck?.(captioner, start);
      return new Map(Object.entries(reading));
    },
  });
  const loaded = { cohere: model('cohere', false), turbo: model('turbo', true) };
  const captioner = new Captioner(loaded, { clean: async (segment) => segment }, settings, (language) => languages.push(language));
  for (const phrase of heard) {
    const [startSeconds, durationSeconds] = phrase;
    const segment: SpeechSegment = { samples: new Float32Array(1), startSeconds, durationSeconds, capped: false, detectedAt: 0 };
    readings.set(segment.samples, phrase);
    const result = await captioner.write(segment);
    captioner.remember(result, result.verdict);
    if (result.languageFound) found.push(startSeconds);
  }
  return { checked, languages, found, written };
};

describe('a language that another model writes', () => {
  test('is noticed when the speech changes to it for good, and when it changes back', async () => {
    const { languages, written } = await caption([...ENGLISH, ...later(RUSSIAN, 60), ...later(MORE_ENGLISH, 120)]);
    expect(languages).toEqual(['en', 'ru', 'en']);
    const firstRussian = written.findIndex(({ language }) => language === 'ru');
    expect(firstRussian).toBe(ENGLISH.length + 2);
    // The words before the change are no help.
    expect(written[firstRussian]).toEqual({ by: 'turbo', language: 'ru', hints: 0 });
    expect(written.at(-1)).toMatchObject({ by: 'cohere', language: 'en' });
  });

  test('is looked for every 10 s, and in every phrase of 2 s while there is doubt, but only in automatic mode', async () => {
    const russian: Heard[] = [
      [60, 3, { ru: 1 }],
      [63, 1.9, { ru: 1 }],
      [65, 2, { ru: 0.7 }],
      [67, 3, { ru: 1 }],
    ];
    const heard = [...ENGLISH, ...russian];
    // The first two lock the language.
    expect((await caption(heard)).checked).toEqual([1.89, 9.25, 15.52, 27.46, 42.46, 60, 65]);
    expect((await caption(heard, { model: 'cohere', language: 'en' })).checked).toEqual([]);
    expect((await caption(heard, { model: 'turbo' })).checked).toEqual([1.89, 9.25]);
  });

  test('can be detected again by the viewer during a check', async () => {
    const { languages, written } = await caption([...ENGLISH, ...later(RUSSIAN, 60)], undefined, (captioner, start) => {
      if (start === 61.47) captioner.redetect();
    });
    expect(languages).toEqual(['en', 'ru']);
    expect(written[ENGLISH.length]).toMatchObject({ by: 'turbo', language: 'ru' });
  });

  test('needs three sure phrases in a row', () => {
    const lock = new LanguageLock(undefined);
    const check = (language: string, probability = 1) => lock.recheck(new Map([[language, probability]]));
    for (let i = 0; i < 2; i++) lock.observe(new Map([['en', 1]]));
    const interruptions: [string, number][] = [['en', 1], ['ru', 0.79], ['de', 1], ['tr', 1]];
    for (const [language, probability] of interruptions) {
      expect([check('ru'), check('ru'), check(language, probability)]).toEqual([false, false, false]);
      expect(lock.current).toBe('en');
    }
    expect([check('ru', 0.8), check('ru', 0.8), check('ru', 0.8)]).toEqual([false, false, true]);
    expect(lock.current).toBe('ru');
    expect(lock.doubted).toBe(false);
  });
});

describe('a language that Whisper hears again and again without being sure', () => {
  const SONG = Array.from({ length: 16 }, (_, i): Heard => {
    const reading: Record<string, number> = i < 2 ? { en: 0.97 } : i % 2 === 0 ? { hi: 0.55, ur: 0.2, en: 0.15 } : { en: 0.6, hi: 0.35 };
    return [i * 5, 4, reading];
  });
  const observe = (lock: LanguageLock, times: number, language: string, probability: number) => {
    for (let i = 0; i < times; i++) lock.observe(new Map([[language, probability]]));
  };

  test('is found after two sure phrases in a wrong one', async () => {
    const { languages, found, written } = await caption(SONG);
    expect(languages).toEqual(['hi']);
    expect(found).toEqual([25]);
    expect(written.map(({ by }) => by)).toEqual([...Array(5).fill('cohere'), ...Array(11).fill('turbo')]);
  });

  test('never replaces a chosen language', async () => {
    const { checked, found, written } = await caption(SONG, { model: 'cohere', language: 'en' });
    expect(checked).toEqual([]);
    expect(found).toEqual([]);
    expect(written.map(({ by }) => by)).toEqual(Array(16).fill('cohere'));
  });

  test('is not found from two sure phrases', () => {
    const lock = new LanguageLock(undefined);
    observe(lock, 6, 'en', 0.7);
    observe(lock, 2, 'ru', 0.99);
    observe(lock, 4, 'en', 0.7);
    expect(lock.current).toBeUndefined();
  });

  test('is looked for from the start when it is detected again', () => {
    const lock = new LanguageLock(undefined);
    observe(lock, 5, 'hi', 0.5);
    lock.redetect();
    observe(lock, 5, 'hi', 0.5);
    expect(lock.current).toBeUndefined();
    observe(lock, 1, 'hi', 0.5);
    expect(lock.current).toBe('hi');
  });
});
