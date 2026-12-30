import { describe, expect, test } from 'bun:test';
import { transcribeWith } from './caption-models.ts';
import { pageStarts } from './caption-pages.ts';
import {
  deservesRetry,
  judge,
  liveWords,
  losesWords,
  mayBeInvented,
  mayShowLive,
  nextHint,
  repeatsItself,
  withoutStrayMark,
  wordsAfter,
  wordsUntil,
} from './caption-quality.ts';
import { Captioner, type Written } from './captioner.ts';
import { DelayLine, type SoundDelay } from './delay-line.ts';
import { DelayedCaptions } from './delayed-captions.ts';
import { createDetokenizer, createPieceDetokenizer } from './detokenizer.ts';
import { EarlierPhrases } from './earlier-phrases.ts';
import { nextState, STOPPED } from './engine-state.ts';
import { FAST_SECONDS, HeadStart } from './head-start.ts';
import { LanguageLock } from './language-lock.ts';
import type { SpeechSegment, VoiceTurn } from './messages.ts';
import { modelsFor } from './models.ts';
import { voiceMarks } from './overlay.ts';
import { PhraseQueue } from './phrase-queue.ts';
import { RecentAudio, SAMPLE_RATE } from './recent-audio.ts';
import { tabMute } from './tab-capture.ts';
import type { TranscribeRequest, Transcription } from './transcriber.ts';
import { audioOf, findRuns, likeliestClasses, splitCaption, timeSentences } from './voice-changes.ts';
import { VoiceTracker } from './voice-tracker.ts';

const spoken = (overrides: Partial<Transcription>): Transcription => ({
  text: 'The music starts in a few minutes.',
  segments: [{ text: ' The music starts in a few minutes.', startSeconds: 0 }],
  tokens: [1, 2, 3, 4, 5, 6, 7, 8],
  givesHint: true,
  language: 'en',
  languageProbability: 1,
  averageLogProbability: -0.2,
  doubtBelow: -0.7,
  noSpeechProbability: 0.01,
  ...overrides,
});

describe('judge', () => {
  test('accepts clear speech and marks shaky speech', () => {
    expect(judge(spoken({}), 3)).toBe('confident');
    expect(judge(spoken({ averageLogProbability: -0.9 }), 3)).toBe('uncertain');
  });

  test('doubts a caption by the scale of the model that wrote it', () => {
    expect(judge(spoken({ averageLogProbability: -0.3 }), 3)).toBe('confident');
    expect(judge(spoken({ averageLogProbability: -0.3, doubtBelow: -0.2 }), 3)).toBe('uncertain');
  });

  test('rejects text that Whisper is likely to have invented', () => {
    expect(judge(spoken({ text: ' ♪ ' }), 3)).toBe('rejected');
    expect(judge(spoken({ noSpeechProbability: 0.8, averageLogProbability: -1.2 }), 3)).toBe('rejected');
    expect(judge(spoken({ tokens: [9, 5, 6, 5, 6, 5, 6, 5, 6], noSpeechProbability: 0.5 }), 3)).toBe('rejected');
  });

  test('tells unusable words apart from silence', () => {
    expect(judge(spoken({ text: 'word '.repeat(40) }), 3)).toBe('garbled');
  });

  test('catches the loops that songs have led to', () => {
    // "wa wa wa", "doo doo doo" and "Keine Lust. Keine Lust.", as long as they were.
    const loops = [
      { run: [3507], length: 133, seconds: 6.784 },
      { run: [13768, 633], length: 147, seconds: 7.648 },
      { run: [6214, 751, 691, 678, 13785], length: 111, seconds: 5.408 },
    ];
    for (const { run, length, seconds } of loops) {
      const tokens = Array.from({ length }, (_, i) => run[i % run.length]!);
      expect(judge(spoken({ tokens }), seconds)).toBe('garbled');
      expect(judge(spoken({ tokens }), seconds, 2)).toBe('garbled');
    }
  });

  test('lets more words through while the player runs fast', () => {
    const fast = spoken({ text: 'word '.repeat(17), tokens: Array.from({ length: 20 }, (_, i) => i) });
    expect(judge(fast, 2)).toBe('garbled');
    expect(judge(fast, 2, 1.5)).toBe('confident');
    expect(judge(fast, 1, 2)).toBe('garbled');
    expect(judge(spoken({}), 1, 0.5)).toBe('confident');
  });

  test('keeps a stock phrase that was probably said', () => {
    expect(judge(spoken({ text: 'Thank you.', noSpeechProbability: 0.5 }), 1)).toBe('rejected');
    expect(judge(spoken({ text: 'Thank you.' }), 1)).toBe('uncertain');
    expect(judge(spoken({ text: 'Thank you.', noSpeechProbability: undefined }), 1)).toBe('confident');
  });

  test('keeps natural repetition', () => {
    expect(judge(spoken({ text: 'no no no', tokens: [7, 7, 7] }), 1)).toBe('confident');
    const no = [1390, 13784, 697, 13784, 697, 13784, 697, 13784, 697, 13785];
    // As Cohere wrote them.
    const byCohere = { noSpeechProbability: undefined };
    expect(judge(spoken({ text: 'No, no, no, no, no.', tokens: no, ...byCohere }), 2.5)).toBe('confident');
    const go = [2275, 13943, 2275, 13943, 2275, 13943, 2275, 13943];
    expect(judge(spoken({ text: 'Go! Go! Go! Go!', tokens: go, ...byCohere }), 1.5)).toBe('confident');
  });

  test('doubts repeated words that Whisper wrote, because it invents them over music', () => {
    const tokens = Array.from({ length: 21 }, (_, i) => [1044, 291, 13][i % 3]!);
    expect(judge(spoken({ text: 'Thank you. '.repeat(7), tokens }), 6)).toBe('uncertain');
  });

  test('compares only short texts with silence, and only of long phrases or under music', () => {
    const tokens = (count: number) => Array.from({ length: count }, (_, i) => i);
    expect(mayBeInvented(tokens(20), 3)).toBe(true);
    expect(mayBeInvented(tokens(20), 2.9)).toBe(false);
    expect(mayBeInvented(tokens(1), 1, true)).toBe(true);
    expect(mayBeInvented(tokens(21), 8, true)).toBe(false);
    expect(mayBeInvented([], 8, true)).toBe(false);
  });

  test('rejects text that is hardly likelier after its sound than after silence', () => {
    expect(judge(spoken({ soundGain: 4.9 }), 3)).toBe('rejected');
    expect(judge(spoken({ soundGain: 5.1 }), 3)).toBe('confident');
    expect(judge(spoken({ soundGain: undefined }), 3)).toBe('confident');
  });
});

test('losesWords spots a final text that drops what was already heard', () => {
  const live = 'Sun Tzu said, In the practical art of war, the best thing';
  expect(losesWords('Sun Tzu said,', live)).toBe(true);
  expect(losesWords('Sun Tzu said: in the practical art of war', live)).toBe(false);
  expect(losesWords('Thank you.', '')).toBe(false);
  expect(losesWords('Sun Tzu said, In the', live, 0.5)).toBe(false);
});

test('repeatsItself spots a phrase said twice in a row', () => {
  expect(repeatsItself('if five to one, to attack him, and to attack him.')).toBe(true);
  expect(repeatsItself('to attack him, to attack him')).toBe(true);
  expect(repeatsItself('ten to the one, to surround him, if five to one, to attack him')).toBe(false);
  expect(repeatsItself('no, no, no')).toBe(false);
});

test('deservesRetry picks stumbles, not silence', () => {
  expect(deservesRetry(spoken({ text: 'to attack him, to attack him' }), 3)).toBe(true);
  expect(deservesRetry(spoken({ text: 'word '.repeat(40) }), 3)).toBe(true);
  expect(deservesRetry(spoken({ text: 'Go! Go! Go! Go!', tokens: [2, 1, 2, 1, 2, 1, 2, 1] }), 3)).toBe(true);
  expect(deservesRetry(spoken({ text: '' }), 3)).toBe(false);
  expect(deservesRetry(spoken({}), 3)).toBe(false);
});

describe('VoiceTracker', () => {
  const anna = new Float32Array([1, 0.1, 0]);
  const ben = new Float32Array([0, 1, 0.1]);

  test('numbers voices in the order they speak and finds them again', () => {
    const voices = new VoiceTracker();
    expect(voices.learn(anna)).toBe(0);
    expect(voices.learn(ben)).toBe(1);
    expect(voices.learn(new Float32Array([3, 0, 0.3]))).toBe(0);
    expect(voices.recognise(ben)).toBe(1);
    voices.reset();
    expect(voices.learn(ben)).toBe(0);
  });

  test('two voices in one phrase are never the same person', () => {
    const voices = new VoiceTracker();
    voices.learn(anna);
    expect(voices.learn(anna, new Set([0]))).toBe(1);
  });

  test('a few words go to a voice that is only similar', () => {
    const voices = new VoiceTracker();
    voices.learn(anna);
    const unclear = new Float32Array([0.4, 0, 0.9]);
    expect(voices.recognise(unclear)).toBeUndefined();
    expect(voices.guess(unclear)).toBe(0);
    expect(voices.guess(unclear, new Set([0]))).toBeUndefined();
  });

  test('recognising an unknown voice does not add it', () => {
    const voices = new VoiceTracker();
    voices.learn(anna);
    expect(voices.recognise(ben)).toBeUndefined();
    expect(voices.learn(ben)).toBe(1);
  });

  test('less than a second of speech finds a known voice but never adds one', () => {
    const voices = new VoiceTracker();
    voices.learn(anna);
    // As similar as 0.3 s of the same person: too little for `recognise`.
    const reply = new Float32Array([0.4, 0, 0.9]);
    expect(voices.identify(reply, 0.3)).toBe(0);
    expect(voices.identify(reply, 0.99)).toBe(0);
    expect(voices.identify(ben, 0.99)).toBeUndefined();
    expect(voices.identify(reply, 1)).toBe(1);
  });
});

test('voiceMarks shows an unknown voice without the colour or dash of another person', () => {
  const settings = { markSpeakers: true, backgroundColor: '#000000' };
  const [known] = voiceMarks([1], 0, settings);
  expect(known!.dash).not.toBe('');
  expect(known!.color).not.toBe('');
  expect(voiceMarks([undefined], 1, settings)).toEqual([{ dash: '', color: '' }]);
  expect(voiceMarks([1], 1, settings)).toEqual([{ dash: '', color: known!.color }]);
  expect(voiceMarks([1, undefined], 1, settings)[1]).toEqual({ dash: known!.dash, color: '' });
});

test('a new language search forgets the voices', async () => {
  const { Worker, chrome } = globalThis;
  const told: unknown[] = [];
  class StandIn {
    constructor(private readonly script: string) {}
    postMessage(command: unknown): void {
      if (this.script === 'voice-worker.js') told.push(command);
    }
  }
  type Listener = (message: unknown, sender: object, reply: (reply: unknown) => void) => boolean;
  const listeners: Listener[] = [];
  const onMessage = { addListener: (listener: Listener) => listeners.push(listener) };
  Object.assign(globalThis, { Worker: StandIn, chrome: { runtime: { onMessage } } });
  try {
    await import('./offscreen.ts');
    const reply = await new Promise((resolve) => listeners[0]!({ target: 'engine', type: 'redetect' }, {}, resolve));
    expect(reply).toEqual({ ok: true });
    expect(told).toEqual([{ type: 'reset' }]);
  } finally {
    Object.assign(globalThis, { Worker, chrome });
  }
});

describe('voice changes', () => {
  /** One digit per frame of 0.1 s: 0 is silence, 1 to 3 one voice, 4 to 6 two voices at once. */
  const framesOf = (digits: string) => [...digits].map(Number);
  const runsIn = (digits: string) =>
    findRuns(framesOf(digits), digits.length / 10).map(({ voice, startSeconds, endSeconds }) => [
      voice,
      Number(startSeconds.toFixed(2)),
      Number(endSeconds.toFixed(2)),
    ]);

  test('likeliestClasses picks the best class of each frame', () => {
    expect(likeliestClasses(new Float32Array([-1, -3, -2, -9, -8, -4]), 3)).toEqual([0, 2]);
  });

  test('findRuns separates voices and ignores pauses, overlaps and blips', () => {
    expect(runsIn('1111100222221111')).toEqual([[1, 0, 0.5], [2, 0.7, 1.2], [1, 1.2, 1.6]]);
    expect(runsIn('1111144422222')).toEqual([[1, 0, 0.5], [2, 0.8, 1.3]]);
    expect(runsIn('1111122001111')).toEqual([[1, 0, 1.3]]);
  });

  test('audioOf joins what one voice says alone', () => {
    const samples = new Float32Array([1, 2, 3, 4, 5, 6, 7, 8]);
    expect([...audioOf(1, samples, [1, 2, 4, 1])]).toEqual([1, 2, 7, 8]);
  });

  const segments = [
    { text: ' Where does it hurt?', startSeconds: 0 },
    { text: ' My arm.', startSeconds: 1.5 },
    { text: ' Since when?', startSeconds: 2.4 },
  ];
  const text = 'Where does it hurt? My arm. Since when?';
  const split = (...turns: [number, number][]) =>
    splitCaption(segments, turns.map(([startSeconds, speaker]) => ({ startSeconds, speaker })), 4).map(
      ({ start, speaker }) => [text.slice(start), speaker],
    );

  test('splitCaption gives every part its own speaker', () => {
    expect(split([0, 0], [1.4, 1], [2.5, 0])).toEqual([[text, 0], ['My arm. Since when?', 1], ['Since when?', 0]]);
  });

  test('splitCaption names the main speaker when a change has no place in the text', () => {
    expect(split([0, 0], [0.6, 1])).toEqual([[text, 1]]);
    expect(split([0, 0], [3.2, 1])).toEqual([[text, 0]]);
    expect(splitCaption(segments, [], 4)).toEqual([{ start: 0, speaker: undefined }]);
  });

  const turnsAt = (...seconds: number[]): VoiceTurn[] => seconds.map((startSeconds, speaker) => ({ startSeconds, speaker }));

  test('timeSentences finds the sentence that starts at a voice change', async () => {
    const heard: Record<number, string> = { 1.4: 'Where does it hurt my', 2.5: 'Where does it hurt? My arm.' };
    expect(await timeSentences(text, turnsAt(0, 1.4, 2.5), async (seconds) => heard[seconds]!)).toEqual([
      { text: 'Where does it hurt? ', startSeconds: 0 },
      { text: 'My arm. ', startSeconds: 1.4 },
      { text: 'Since when?', startSeconds: 2.5 },
    ]);
    expect(await timeSentences('痛いですか？腕です。', turnsAt(0, 1), async () => '痛いですか？')).toEqual([
      { text: '痛いですか？', startSeconds: 0 },
      { text: '腕です。', startSeconds: 1 },
    ]);
  });

  test('timeSentences leaves out a change in the middle of a sentence', async () => {
    const long = 'I went to the market and bought some apples. Then home.';
    expect(await timeSentences(long, turnsAt(0, 1), async () => 'I went to')).toEqual([{ text: long, startSeconds: 0 }]);
  });

  /** A live caption with two voice changes, for which the model answers so often and then never, unless it is aborted. */
  const splitLive = (answers: string[], enough: AbortSignal) => {
    const transcribe = async ({ signal }: TranscribeRequest) => {
      const answer = answers.shift();
      if (answer !== undefined) return spoken({ text: answer });
      return new Promise<never>((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason)));
    };
    const cohere = { transcribe, release: async () => undefined };
    const captioner = new Captioner({ cohere }, { clean: async (heard) => heard }, { model: 'cohere', language: 'en' });
    const segment = { samples: new Float32Array(4 * SAMPLE_RATE), startSeconds: 0, durationSeconds: 4, detectedAt: 0, capped: false };
    const result = { ...spoken({ text, segments: undefined }), model: 'cohere' as const, earlier: undefined };
    const written = { segment, result, verdict: 'confident' as const, retried: false, invented: [], languageFound: false };
    return captioner.split(written, turnsAt(0, 1.4, 2.5), enough, true);
  };

  test('a live caption gets every dash found in time, and the ones found so far when time is up', async () => {
    const myArm = { start: text.indexOf('My arm.'), speaker: 1 };
    const all = await splitLive(['Where does it hurt my', 'Where does it hurt? My arm.'], new AbortController().signal);
    expect(all).toEqual([{ start: 0, speaker: 0 }, myArm, { start: text.indexOf('Since when?'), speaker: 2 }]);
    const time = new AbortController();
    const some = splitLive(['Where does it hurt my'], time.signal);
    setTimeout(() => time.abort());
    expect(await some).toEqual([{ start: 0, speaker: 0 }, myArm]);
  });

  test('a live caption comes without dashes when the next phrase is finished first', async () => {
    const next = new AbortController();
    const parts = splitLive([], next.signal);
    next.abort();
    expect(await parts).toEqual([{ start: 0, speaker: 2 }]);
    expect(await splitLive(['Where does it hurt my'], AbortSignal.abort())).toEqual([{ start: 0, speaker: 2 }]);
  });
});

test('RecentAudio keeps phrases where they were said', () => {
  const recent = new RecentAudio();
  recent.add(new Float32Array(SAMPLE_RATE).fill(1), 100);
  const heard = recent.add(new Float32Array(SAMPLE_RATE).fill(2), 103);
  const secondsAgo = (seconds: number) => heard[heard.length - Math.round(seconds * SAMPLE_RATE)];
  expect([0.5, 1.5, 3.5, 4.5].map(secondsAgo)).toEqual([2, 0, 1, 0]);
  expect(recent.add(new Float32Array(SAMPLE_RATE).fill(3), 500).filter((sample) => sample !== 0)).toHaveLength(SAMPLE_RATE);
});

test('nextHint skips tiny captions and forgets after a doubtful one or a guessed language', () => {
  const earlier = [1, 2, 3, 4, 5, 6];
  const caption = [7, 8, 9, 10, 11];
  expect(nextHint(earlier, spoken({ tokens: caption }), 'confident')).toEqual(caption);
  expect(nextHint(earlier, spoken({ tokens: [7, 8] }), 'confident')).toEqual(earlier);
  expect(nextHint(earlier, spoken({ tokens: caption }), 'uncertain')).toEqual([]);
  expect(nextHint(earlier, spoken({ tokens: caption, languageProbability: 0.3 }), 'confident')).toEqual([]);
  expect(nextHint(earlier, spoken({ tokens: caption, givesHint: false }), 'confident')).toEqual([]);
});

test('mayShowLive shows words that Cohere doubts a little, and hides bad ones', () => {
  const heard = (averageLogProbability: number) => spoken({ averageLogProbability, doubtBelow: -0.2 });
  expect(judge(heard(-0.4), 4)).toBe('uncertain');
  expect([-0.1, -0.4, -0.8].map((average) => mayShowLive(heard(average), 4, 1))).toEqual([true, true, false]);
});

test('withoutStrayMark drops the end of the sentence before', () => {
  expect(withoutStrayMark('. But we are')).toBe('But we are');
  expect(withoutStrayMark(', pensando en ti,')).toBe('pensando en ti,');
  expect(withoutStrayMark('! ¡Busca un hueco')).toBe('¡Busca un hueco');
  expect(withoutStrayMark('... ¡Destacar!')).toBe('... ¡Destacar!');
  expect(withoutStrayMark("'Cause I know")).toBe("'Cause I know");
});

test('wordsAfter keeps the live words that come after a cut', () => {
  expect(wordsAfter('to capture a regiment,', 'to capture a regiment a detachment or')).toBe('a detachment or');
  expect(wordsAfter('to capture a regiment', 'to capture a')).toBe('');
});

test('wordsAfter finds the words after a cut in languages without spaces', () => {
  expect(wordsAfter('今日はいい天気です。', '今日はいい天気です明日は雨が降ります')).toBe('明日は雨が降ります');
  expect(wordsAfter('今天天气很好。', '今天天气很好我们去公园吧')).toBe('我们去公园吧');
});

test('wordsUntil keeps as many live words as the cut phrase has of their sound', () => {
  const live = 'to capture a regiment a detachment or';
  expect([0.5, 1, 1.2].map((coverage) => wordsUntil(live, coverage))).toEqual(['to capture a regiment', live, live]);
  // Eleven words, of which half is rounded up to six.
  const japanese = '今日はいい天気です明日は雨が降ります';
  expect([0.5, 1, 1.2].map((coverage) => wordsUntil(japanese, coverage))).toEqual(['今日はいい天気です明日', japanese, japanese]);
  expect(wordsUntil('', 0.5)).toBe('');
});

test('wordsUntil and wordsAfter together give every live word once', () => {
  for (const [live, space] of [
    ['to capture a regiment a detachment or', ' '],
    ['今日はいい天気です明日は雨が降ります', ''],
  ] as const) {
    for (const coverage of [0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.2]) {
      const start = wordsUntil(live, coverage);
      const rest = wordsAfter(start, live);
      expect(rest ? start + space + rest : start).toBe(live);
    }
  }
});

describe('LanguageLock', () => {
  const heard = (language: string, probability: number) => new Map([[language, probability], ['de', 1 - probability]]);

  test('sure phrases outweigh more unsure ones and lock the language', () => {
    const lock = new LanguageLock(undefined);
    for (const probability of [0.73, 0.59, 0.64, 0.64]) {
      expect(lock.observe(heard('en', probability)).language).toBe('en');
    }
    expect(lock.current).toBeUndefined();
    expect(lock.observe(heard('es', 1))).toEqual({ language: 'es', probability: 1 });
    expect(lock.current).toBeUndefined();
    lock.observe(heard('es', 1));
    expect(lock.current).toBe('es');
    lock.redetect();
    expect(lock.current).toBeUndefined();
    expect(lock.guess(heard('en', 0.7)).language).toBe('en');
  });

  test('does not lock while two languages are almost equally likely', () => {
    const lock = new LanguageLock(undefined);
    for (const language of ['es', 'pt']) lock.observe(heard(language, 1));
    for (const language of ['es', 'pt', 'es', 'pt', 'es']) lock.observe(heard(language, 0.9));
    expect(lock.current).toBeUndefined();
  });

  test('an unsure phrase gets the leading language, and a guess is not remembered', () => {
    const lock = new LanguageLock(undefined);
    lock.observe(heard('es', 0.9));
    expect(lock.observe(heard('en', 0.6)).language).toBe('es');
    for (let i = 0; i < 5; i++) expect(lock.guess(heard('en', 0.8)).language).toBe('es');
    expect(lock.guess(heard('en', 1)).language).toBe('en');
    expect(lock.guess(heard('en', 0.6)).language).toBe('es');
  });

  test('a chosen language is never overridden', () => {
    const lock = new LanguageLock('ja');
    for (let i = 0; i < 3; i++) lock.observe(heard('en', 1));
    expect(lock.current).toBe('ja');
    lock.redetect();
    expect(lock.current).toBe('ja');
  });
});

test('modelsFor lets Whisper find the language and Cohere caption the ones it knows', () => {
  expect(modelsFor('cohere', undefined)).toEqual(['turbo', 'cohere']);
  expect(modelsFor('cohere', 'fr')).toEqual(['cohere']);
  expect(modelsFor('cohere', 'ru')).toEqual(['turbo']);
  expect(modelsFor('small', 'fr')).toEqual(['small']);
});

test('transcribeWith lets Cohere caption as soon as Whisper is sure of a language it knows', async () => {
  const captionedBy = async (language: string, probability: number) => {
    const model = (name: string) => ({
      transcribe: async (request: { language: string }) => spoken({ text: `${name} ${request.language}` }),
      release: async () => undefined,
    });
    const turbo = { ...model('whisper'), detectLanguage: async () => new Map() };
    const request = { samples: new Float32Array(1), durationSeconds: 1, previousTokens: [] };
    const { text, languageProbability } = await transcribeWith(
      { cohere: model('cohere'), turbo },
      'cohere',
      { language, probability },
      request,
    );
    return [text, languageProbability];
  };
  expect(await captionedBy('fr', 0.9)).toEqual(['cohere fr', 0.9]);
  expect(await captionedBy('fr', 0.3)).toEqual(['whisper fr', 0.3]);
  expect(await captionedBy('ru', 0.9)).toEqual(['whisper ru', 0.9]);
});

test('transcribeWith captions a phrase alone when Cohere writes nothing after the earlier ones', async () => {
  const captioned = async (afterEarlier: string) => {
    const transcribe = async ({ earlier }: { earlier?: unknown }) => spoken({ text: earlier ? afterEarlier : 'alone' });
    const cohere = { transcribe, release: async () => undefined };
    const earlier = { samples: new Float32Array(1), tokens: [5] };
    const request = { samples: new Float32Array(1), durationSeconds: 2, previousTokens: [], earlier };
    return (await transcribeWith({ cohere }, 'cohere', { language: 'es', probability: 1 }, request)).text;
  };
  expect(await captioned('together')).toBe('together');
  expect(await captioned('')).toBe('alone');
});

describe('Captioner', () => {
  const phrase = (startSeconds: number) => ({
    samples: new Float32Array(4 * SAMPLE_RATE),
    startSeconds,
    durationSeconds: 4,
    detectedAt: 0,
    capped: false,
  });
  const captionerWith = (write: (request: TranscribeRequest) => Partial<Transcription>) => {
    const transcribe = async (request: TranscribeRequest) => spoken({ givesHint: false, ...write(request) });
    const cohere = { transcribe, release: async () => undefined };
    return new Captioner({ cohere }, { clean: async (heard) => heard }, { model: 'cohere', language: 'en' });
  };
  const youKnow = {
    text: 'You know, you know, you know, you know.',
    tokens: [1, 2, 3, 1, 2, 3, 1, 2, 3, 1, 2, 3],
    noSpeechProbability: undefined,
  };

  test('does not trust repeated words that only come out after earlier phrases', async () => {
    const captioner = captionerWith(({ earlier }) => (earlier ? youKnow : { text: 'One day it all will come' }));
    const first = await captioner.write(phrase(0));
    captioner.remember(first, first.verdict);
    expect((await captioner.write(phrase(4))).result.text).toBe('One day it all will come');
  });

  test('shows repeated words that come out alone too', async () => {
    let written = 0;
    const captioner = captionerWith(() => (written++ === 0 ? { text: 'One day it all will come' } : youKnow));
    const first = await captioner.write(phrase(0));
    captioner.remember(first, first.verdict);
    const { result, verdict } = await captioner.write(phrase(4));
    expect([result.text, verdict]).toEqual([youKnow.text, 'confident']);
  });

  test('repeated words are no context for the next phrase', async () => {
    const heardAfter: boolean[] = [];
    const captioner = captionerWith(({ earlier }) => {
      heardAfter.push(earlier !== undefined);
      return youKnow;
    });
    for (const start of [0, 4]) {
      const written = await captioner.write(phrase(start));
      captioner.remember(written, written.verdict);
    }
    expect(heardAfter).toEqual([false, false]);
  });

  test('better words are never repeated ones', async () => {
    const captioner = captionerWith(({ keepLike }) => (keepLike ? youKnow : { text: 'One day it all will come' }));
    expect(await captioner.improve(await captioner.write(phrase(0)), [phrase(4)])).toBeUndefined();
  });

  test('allows for the speed of the player', async () => {
    const captioner = captionerWith(() => ({ text: 'word '.repeat(40) }));
    expect((await captioner.write(phrase(0))).verdict).toBe('garbled');
    captioner.speed = 2;
    expect((await captioner.write(phrase(0))).verdict).toBe('confident');
  });

  const sung = (startSeconds: number) => ({ ...phrase(startSeconds), withMusic: new Float32Array(1) });
  const realWords = { text: 'Bir gün her şey geçecek', tokens: [11, 12, 13, 14, 15], soundGain: 30 };
  const credit = { text: 'Altyazı M.K.', tokens: [21, 22, 23, 24, 25], soundGain: 1 };
  const thanks = { text: 'İzlediğiniz için teşekkürler.', tokens: [31, 32, 33, 34, 35], soundGain: 1 };

  /**
   * Three phrases under music in Turkish, so by Whisper. The second one is written twice: `tries` are its texts with the
   * hint of the first one and without. Gives what became of it, and the hint of every try.
   */
  const writeSung = async (...tries: [Partial<Transcription>, Partial<Transcription>]) => {
    const answers = [{}, ...tries, {}];
    const hints: number[][] = [];
    const transcribe = async ({ previousTokens, underMusic }: TranscribeRequest) => {
      hints.push(previousTokens);
      const { soundGain, ...answer } = answers.shift()!;
      return spoken({ language: 'tr', ...answer, soundGain: underMusic ? soundGain : undefined });
    };
    const turbo = { transcribe, detectLanguage: async () => new Map(), release: async () => undefined };
    // Like the real one, it leaves no sign of the music.
    const clean = async ({ withMusic, ...segment }: SpeechSegment) => segment;
    const captioner = new Captioner({ turbo }, { clean }, { model: 'cohere', language: 'tr' });
    const lines: Written[] = [];
    for (const start of [0, 4, 8]) {
      const written = await captioner.write(sung(start));
      captioner.remember(written, written.verdict);
      lines.push(written);
    }
    return { written: lines[1]!, hints };
  };

  test('writes an invented line again without the hint, and keeps it out of the next hint', async () => {
    const { written, hints } = await writeSung(credit, realWords);
    expect([written.result.text, written.verdict, written.retried]).toEqual([realWords.text, 'confident', true]);
    expect(hints).toEqual([[], spoken({}).tokens, [], realWords.tokens]);
  });

  test('leaves out a line that is invented without the hint too', async () => {
    const { written, hints } = await writeSung(credit, thanks);
    expect([written.verdict, written.retried]).toEqual(['rejected', true]);
    expect(hints).toEqual([[], spoken({}).tokens, [], []]);
  });

  test('music changes nothing about what Cohere writes', async () => {
    const thankYou = { text: 'Thank you.', tokens: [1, 2, 3], noSpeechProbability: undefined };
    const write = async (heard: SpeechSegment) => {
      const { result, verdict, retried, invented } = await captionerWith(() => thankYou).write(heard);
      return { result, verdict, retried, invented };
    };
    const underMusic = await write(sung(0));
    expect(underMusic).toEqual(await write(phrase(0)));
    expect(underMusic.result.soundGain).toBeUndefined();
    expect([underMusic.verdict, underMusic.retried, underMusic.invented]).toEqual(['confident', false, []]);
  });

  test('falls back to live words unless either try showed that they were invented', async () => {
    const garbled = { text: 'kelime '.repeat(40) };
    const { written: unusable } = await writeSung(garbled, garbled);
    expect(unusable.verdict).toBe('garbled');
    expect(liveWords(unusable, 'Altyazı M.K')).toBe('Altyazı M.K');
    const { written: invented } = await writeSung(credit, thanks);
    expect(liveWords(invented, 'altyazı M.K')).toBe('');
    expect(liveWords(invented, 'İzlediğiniz için teşekkürler')).toBe('');
    expect(liveWords(invented, realWords.text)).toBe(realWords.text);
    const { written: replaced } = await writeSung(credit, realWords);
    expect(liveWords(replaced, credit.text)).toBe('');
  });
});

describe('EarlierPhrases', () => {
  const phrase = (startSeconds: number, durationSeconds: number) => ({
    samples: new Float32Array(durationSeconds * SAMPLE_RATE).fill(startSeconds),
    startSeconds,
    durationSeconds,
  });
  const filled = (...phrases: [number, number][]) => {
    const earlier = new EarlierPhrases();
    for (const [start, duration] of phrases) {
      earlier.add(phrase(start, duration), spoken({ language: 'es', tokens: [start] }));
    }
    return earlier;
  };

  test('gives the sound and tokens in order, with at most a short pause between phrases', () => {
    const { samples, tokens } = filled([1, 4], [5, 3]).before(phrase(60, 5), 'es')!;
    expect(tokens).toEqual([1, 5]);
    expect(samples.length).toBe(7.6 * SAMPLE_RATE);
    expect([samples[0], samples[4 * SAMPLE_RATE], samples.at(-1)]).toEqual([1, 5, 0]);
  });

  test('keeps the newest phrases that fit in 20 s with the new one', () => {
    const earlier = filled([1, 7], [8, 7], [15, 5]);
    expect(earlier.before(phrase(20, 8), 'es')!.tokens).toEqual([8, 15]);
    expect(earlier.before(phrase(20, 9), 'es')!.tokens).toEqual([15]);
  });

  test('leaves out the phrase itself and later ones', () => {
    const earlier = filled([1, 4], [5, 4], [9, 4]);
    expect(earlier.before(phrase(5, 4), 'es')!.tokens).toEqual([1]);
    expect(earlier.before(phrase(1, 4), 'es')).toBeUndefined();
  });

  test('keeps the ones before a line that waits while 30 s after it are captioned', () => {
    const earlier = filled([0, 8], [8, 8], [16, 4], [20, 8], [28, 8], [36, 8], [44, 6], [50, 8]);
    expect(earlier.before(phrase(20, 4), 'es')!.tokens).toEqual([8, 16]);
    expect(earlier.before(phrase(20, 0), 'es')!.tokens).toEqual([0, 8, 16]);
    expect(earlier.before(phrase(58, 6), 'es')!.tokens).toEqual([44, 50]);
  });

  test('gives the better words of a phrase, but not once it is forgotten', () => {
    const earlier = filled([1, 4], [5, 4]);
    earlier.replace(phrase(1, 4), [7, 8]);
    expect(earlier.before(phrase(9, 4), 'es')!.tokens).toEqual([7, 8, 5]);
    earlier.clear();
    earlier.replace(phrase(1, 4), [7, 8]);
    expect(earlier.before(phrase(9, 4), 'es')).toBeUndefined();
  });

  test('starts over in another language and after clear', () => {
    const earlier = filled([1, 4]);
    expect(earlier.before(phrase(5, 4), 'en')).toBeUndefined();
    earlier.add(phrase(5, 4), spoken({ language: 'en', tokens: [9] }));
    expect(earlier.before(phrase(9, 4), 'en')!.tokens).toEqual([9]);
    earlier.clear();
    expect(earlier.before(phrase(9, 4), 'en')).toBeUndefined();
  });
});

describe('pageStarts', () => {
  const pages = (text: string, room: number) => {
    const starts = pageStarts(text, (start, end) => end - start <= room);
    return starts.map((start, i) => text.slice(start, starts[i + 1]).trim());
  };

  test('keeps a caption that fits whole', () => {
    expect(pages('Si ta vie est tracée', 30)).toEqual(['Si ta vie est tracée']);
  });

  test('breaks between words in languages without spaces', () => {
    const japanese = '今日はとてもいい天気ですね。今日はとてもいい天気ですね。今日はとてもいい天気ですね。今日はとてもいい天気ですね。今日はとてもいい天気ですね。はい';
    expect(japanese).toHaveLength(72);
    expect(pages(japanese, 50)).toEqual(['今日はとてもいい天気ですね。今日はとてもいい天気ですね。今日はとてもいい', '天気ですね。今日はとてもいい天気ですね。今日はとてもいい天気ですね。はい']);
    expect(pages('ภาษาไทยไม่มีช่องว่างระหว่างคำ', 20)).toEqual(['ภาษาไทยไม่มีช่อง', 'ว่างระหว่างคำ']);
  });

  test('keeps punctuation with its word in languages without spaces', () => {
    expect(pages('今日は「天気」です。', 5)).toEqual(['今日は', '「天気」', 'です。']);
  });

  test('makes pages about equally long', () => {
    expect(pages('one two three four five six seven', 30)).toEqual(['one two three', 'four five six seven']);
  });

  test('prefers to end a page after punctuation', () => {
    expect(pages('aaaa bbbb, cccc dddd eeee', 20)).toEqual(['aaaa bbbb,', 'cccc dddd eeee']);
  });

  test('does not end a page after punctuation that comes far too early', () => {
    expect(pages('aa, bbbb cccc dddd eeee ffff', 20)).toEqual(['aa, bbbb cccc', 'dddd eeee ffff']);
  });

  test('gives a word that does not fit a page of its own, and loses nothing', () => {
    const text = 'un anticonstitutionnellement long mot';
    expect(pages(text, 10)).toEqual(['un', 'anticonstitutionnellement', 'long mot']);
  });
});

describe('nextState', () => {
  const listening = { ...STOPPED, phase: 'listening' as const, tabId: 7, skippedSeconds: 2 };

  test('adds up skipped audio', () => {
    expect(nextState(listening, { target: 'ui', type: 'skipped', seconds: 3 }).skippedSeconds).toBe(5);
  });

  test('stopping forgets the tab but keeps the reason it failed', () => {
    const failed = nextState(listening, { target: 'ui', type: 'error', message: 'GPU lost' });
    expect(nextState(failed, { target: 'ui', type: 'stopped' })).toEqual({ ...STOPPED, problem: 'GPU lost' });
    expect(nextState(listening, { target: 'ui', type: 'stopped' })).toEqual(STOPPED);
  });
});

describe('tabMute', () => {
  const [captioned, stopped] = [{ phase: 'listening' as const }, { phase: 'stopped' as const }];

  test('mutes the captioned tab from the start, and no other one', () => {
    expect(tabMute({ silent: true, phase: 'starting', mutedBy: undefined })).toBe(true);
    expect(tabMute({ silent: true, ...captioned, mutedBy: undefined })).toBe(true);
    expect(tabMute({ silent: true, ...stopped, mutedBy: undefined })).toBeUndefined();
  });

  test('leaves a muted tab muted after captions stopped', () => {
    expect(tabMute({ silent: true, ...stopped, mutedBy: 'earsight' })).toBeUndefined();
  });

  test('unmutes its own tabs when the viewer wants sound, also while stopped', () => {
    for (const state of [captioned, stopped]) expect(tabMute({ silent: false, ...state, mutedBy: 'earsight' })).toBe(false);
  });

  test('leaves alone what somebody else muted, and tabs that are heard', () => {
    for (const state of [captioned, stopped]) {
      // Muting it once more would make it Earsight's, and unmute it later.
      for (const silent of [true, false]) expect(tabMute({ silent, ...state, mutedBy: 'other' })).toBeUndefined();
      expect(tabMute({ silent: false, ...state, mutedBy: undefined })).toBeUndefined();
    }
  });
});

describe('PhraseQueue', () => {
  function setUp() {
    const gate = Promise.withResolvers<void>();
    const log: string[] = [];
    const queue = new PhraseQueue<number>(
      async (item) => {
        await gate.promise;
        log.push(`caption ${item}`);
      },
      async (item, signal) => {
        await gate.promise;
        log.push(signal.aborted ? `cancelled ${item}` : `preview ${item}`);
      },
      (item) => log.push(`replaced ${item}`),
    );
    return { log, queue, release: () => (gate.resolve(), queue.idle()) };
  }

  test('keeps one waiting phrase and reports what it replaces', async () => {
    const { log, queue, release } = setUp();
    for (const item of [1, 2, 3, 4]) queue.pushFinished(item);
    await release();
    expect(log).toEqual(['replaced 2', 'replaced 3', 'caption 1', 'caption 4']);
  });

  test('a finished phrase cancels the running preview and drops the waiting one', async () => {
    const { log, queue, release } = setUp();
    queue.pushPreview(1);
    queue.pushPreview(2);
    queue.pushFinished(3);
    await release();
    expect(log).toEqual(['cancelled 1', 'caption 3']);
  });

  test('only the newest waiting preview runs', async () => {
    const { log, queue, release } = setUp();
    for (const item of [1, 2, 3]) queue.pushPreview(item);
    await release();
    expect(log).toEqual(['preview 1', 'preview 3']);
  });
});

test('detokenizer joins characters split across tokens', () => {
  const detokenize = createDetokenizer({ 'Ġd': 0, 'Ã': 1, '©': 2, jÃ: 3, ł: 4 });
  expect(detokenize([0, 1, 2, 3])).toStartWith(' dé');
});

test('piece detokenizer restores spaces and lone bytes and drops special tokens', () => {
  const vocab = { '▁d': 0, '<0xC3>': 1, '<0xA9>': 2, 'jà': 3, '<|fr|>': 4 };
  const detokenize = createPieceDetokenizer({ model: { vocab }, added_tokens: [{ id: 4 }] });
  expect(detokenize([4, 0, 1, 2, 3])).toBe(' déjà');
});

describe('DelayLine', () => {
  const RATE = 48_000;
  const song = (position: number) => Math.sin((2 * Math.PI * 440 * position) / RATE);
  /** A tab whose player goes through a song at the speed given, 0 while it is paused. The line holds a second. */
  const openTab = () => {
    let time = 0;
    let position = 0;
    const heard = { frames: 0 };
    const line = new DelayLine(RATE, (left) => void (heard.frames += left.length), 1);
    const run = (seconds: number, speed: number) => {
      const played: number[] = [];
      const places: number[] = [];
      for (let block = Math.round((seconds * RATE) / 128); block > 0; block--) {
        const sound = Float32Array.from({ length: 128 }, () => (speed === 0 ? 0 : song((position += speed) - speed)));
        const out = new Float32Array(128);
        const place = line.process(sound, sound, time, out, new Float32Array(128));
        time += 128 / RATE;
        if (place === undefined) continue;
        played.push(...out);
        places.push(place);
      }
      return { played, places };
    };
    const set = (state: SoundDelay, fast = false) => line.set({ state, fast, from: time });
    return { run, set, heard, skipTo: (seconds: number) => (position = seconds * RATE) };
  };
  /** How far the sound is from the song played at normal speed from this second on. */
  const errorFrom = (seconds: number, played: number[]) =>
    played.reduce((worst, sample, i) => Math.max(worst, Math.abs(sample - song(seconds * RATE + i))), 0);

  test('plays the tab on time until its player is protected', () => {
    const { played, places } = openTab().run(0.1, 1);
    expect(places[0]).toBe(0);
    expect(errorFrom(0, played)).toBeLessThan(1e-6);
  });

  test('gets ahead of a fast player without silence, and what is heard has normal speed', () => {
    const tab = openTab();
    tab.set('playing', true);
    const fast = tab.run(2, 1.5);
    tab.set('playing');
    const normal = tab.run(1, 1);
    const played = [...fast.played, ...normal.played];
    expect(played.length / RATE).toBeGreaterThan(2.7);
    // Going back to normal moves the song by less than one sample, which is 0.06 of this tone.
    expect(errorFrom(0, played)).toBeLessThan(0.06);
    // One second gained in two, and the quarter of a second it starts with, which a fast player brings sooner.
    expect(tab.heard.frames / RATE - normal.places.at(-1)!).toBeCloseTo(1 + 0.25 / 1.5, 1);
  });

  test('gets ahead by silence when the player cannot run fast', () => {
    const tab = openTab();
    tab.set('playing');
    expect(tab.run(0.99, 1).played).toEqual([]);
    expect(errorFrom(0, tab.run(1, 1).played)).toBeLessThan(1e-6);
  });

  test('waits while the player pauses, and then goes on without a hole', () => {
    const tab = openTab();
    tab.set('playing', true);
    const { played } = tab.run(1.5, 1.5);
    tab.set('paused', true);
    expect(tab.run(0.5, 0).played).toEqual([]);
    tab.set('playing', true);
    played.push(...tab.run(1, 1.5).played);
    expect(played.length / RATE).toBeGreaterThan(2.2);
    expect(errorFrom(0, played)).toBeLessThan(0.06);
  });

  test('starts again at once after a skip, also when another song loads first', () => {
    const tab = openTab();
    tab.set('playing', true);
    tab.run(1, 1.5);
    tab.set('seeking', true);
    tab.skipTo(30);
    const skipped = tab.run(0.5, 1.5).played;
    expect(skipped.length / RATE).toBeGreaterThan(0.2);
    expect(errorFrom(30, skipped)).toBeLessThan(0.01);
    tab.set('seeking');
    tab.set('paused');
    tab.run(0.3, 0);
    tab.set('playing', true);
    tab.skipTo(60);
    const next = tab.run(0.5, 1.5).played;
    expect(next.length / RATE).toBeGreaterThan(0.2);
    expect(errorFrom(60, next)).toBeLessThan(0.01);
  });

  test('plays other sound on time when it keeps coming while the player is paused', () => {
    const tab = openTab();
    tab.set('playing', true);
    tab.run(1, 1.5);
    tab.set('paused');
    expect(tab.run(0.49, 1).played).toEqual([]);
    expect(tab.run(0.5, 1).played.length / RATE).toBeGreaterThan(0.45);
  });

  test('keeps waiting when only short sounds come while the player is paused', () => {
    const tab = openTab();
    tab.set('playing', true);
    const { played } = tab.run(1, 1.5);
    tab.set('paused');
    for (const speed of [1, 0, 1, 0]) expect(tab.run(0.3, speed).played).toEqual([]);
    tab.set('playing', true);
    played.push(...tab.run(0.2, 1.5).played);
    expect(errorFrom(0, played)).toBeLessThan(0.01);
  });
});

describe('HeadStart', () => {
  /** The page script answers by changing the speed, unless it is missing. */
  const openPlayer = (playbackRate = 1, answers = true) => {
    const player = {
      currentTime: 100,
      playbackRate,
      dispatchEvent: (event: Event) => {
        if (answers) player.playbackRate = (event as CustomEvent<number | undefined>).detail || 1;
        return true;
      },
    };
    return player;
  };

  test('lets the player run fast until it is ahead, and then gives its speed back for good', () => {
    const [headStart, player] = [new HeadStart(), openPlayer()];
    headStart.run(player);
    expect(headStart.isFast(player)).toBe(true);
    player.currentTime += FAST_SECONDS - 1;
    expect(headStart.isDone(player)).toBe(false);
    player.currentTime += 1;
    expect(headStart.isDone(player)).toBe(true);
    expect(player.playbackRate).toBe(1);
    headStart.run(player);
    expect(player.playbackRate).toBe(1);
  });

  test('keeps what it gained over a pause and another song, and starts again after a skip', () => {
    const [headStart, player] = [new HeadStart(), openPlayer()];
    headStart.run(player);
    player.currentTime += FAST_SECONDS - 5;
    headStart.stop();
    expect(player.playbackRate).toBe(1);
    player.currentTime = 0;
    headStart.run(player);
    player.currentTime = 5;
    expect(headStart.isDone(player)).toBe(true);
    headStart.reset();
    headStart.run(player);
    expect(headStart.isFast(player)).toBe(true);
    expect(headStart.isDone(player)).toBe(false);
  });

  test('leaves a player alone that has a speed of its own or no page script', () => {
    for (const player of [openPlayer(1.25), openPlayer(1, false)]) {
      const own = player.playbackRate;
      const headStart = new HeadStart();
      headStart.run(player);
      expect(headStart.isFast(player)).toBe(false);
      expect(player.playbackRate).toBe(own);
    }
  });
});

describe('DelayedCaptions', () => {
  const caption = (startSeconds: number, durationSeconds: number) => ({
    target: 'ui' as const,
    type: 'caption' as const,
    caption: { text: 'x', uncertain: false, language: 'en', parts: [], startSeconds, durationSeconds, latencyMs: 0 },
  });
  const preview = (text: string) => ({
    target: 'ui' as const,
    type: 'preview' as const,
    preview: { text, stableLength: 0, speaker: undefined, latencyMs: 0 },
  });

  test('shows each caption half a second before its sound is played, in order', () => {
    const held = new DelayedCaptions();
    held.add(caption(12, 2), 12);
    held.add(caption(10, 2), 10);
    expect(held.due(9.4)).toEqual([]);
    expect(held.due(9.5).map((event) => event.type === 'caption' && event.caption.startSeconds)).toEqual([10]);
    expect(held.due(11.5)).toHaveLength(1);
  });

  test('a finished caption replaces the waiting previews of its phrase only', () => {
    const held = new DelayedCaptions();
    held.add(preview('early'), 10);
    held.add(preview('next phrase'), 14);
    held.add(caption(10, 3), 10);
    expect(held.due(20).map((event) => event.type)).toEqual(['caption', 'preview']);
  });
});
