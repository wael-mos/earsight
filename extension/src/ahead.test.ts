import { afterAll, describe, expect, test } from 'bun:test';
import { AheadFeeder, choosePlayer } from './ahead-feeder.ts';
import { AheadFile, partOf } from './ahead-file.ts';
import { AheadListener, isLastPhraseOf, mayTakeOver } from './ahead-listener.ts';
import { AheadPlan, Lead } from './ahead-plan.ts';
import { aheadScripts, siteToAsk } from './ahead-sites.ts';
import type { Captioner, Written } from './captioner.ts';
import type { AheadCommand, EngineEvent, SpeechSegment, SpeechWorkerEvent } from './messages.ts';
import { Mp3FileSound, Mp3Sound } from './mp3-sound.ts';
import { Mp4FileSound } from './mp4-file-sound.ts';
import { Mp4Sound } from './mp4-sound.ts';
import type { PlayerRank } from './player-state.ts';
import type { Voices } from './voices.ts';
import { WebmSound, type SoundPiece } from './webm-sound.ts';

const element = (id: number[], data: number[]) => [...id, 0x40 | (data.length >> 8), data.length & 255, ...data];
const block = (milliseconds: number) => [0x81, milliseconds >> 8, milliseconds & 255, 0x80, 7, 7, 7];
const cluster = (milliseconds: number, ...blocks: number[]) =>
  element(
    [0x1f, 0x43, 0xb6, 0x75],
    [...element([0xe7], [milliseconds >> 8, milliseconds & 255]), ...blocks.flatMap((time) => element([0xa3], block(time)))],
  );
const EBML = element([0x1a, 0x45, 0xdf, 0xa3], [1, 2, 3]);
const SEGMENT = [0x18, 0x53, 0x80, 0x67, 0x01, 255, 255, 255, 255, 255, 255, 255];
const TRACKS = element([0x16, 0x54, 0xae, 0x6b], [9, 9]);

describe('WebmSound', () => {
  const file = [...EBML, ...SEGMENT, ...TRACKS, ...cluster(0, 0, 480), ...cluster(500, 0, 300)];

  test('finds the same pieces however the file arrives', () => {
    for (const size of [1, 7, file.length]) {
      const webm = new WebmSound();
      const pieces: SoundPiece[] = [];
      for (let at = 0; at < file.length; at += size) pieces.push(...webm.push(Uint8Array.from(file.slice(at, at + size))));
      expect(pieces.map(({ startSeconds }) => startSeconds)).toEqual([0, 0.5]);
      expect(pieces[1]!.endSeconds).toBeCloseTo(0.82);
      expect([...pieces[1]!.init]).toEqual([...EBML, ...SEGMENT, ...TRACKS]);
      expect([...pieces[1]!.bytes]).toEqual(cluster(500, 0, 300));
    }
  });

  test('reads times inside block groups', () => {
    const group = element([0xa0], element([0xa1], block(140)));
    const data = [...element([0xe7], [100]), ...group];
    const [piece] = new WebmSound().push(Uint8Array.from(element([0x1f, 0x43, 0xb6, 0x75], data)));
    expect(piece!.endSeconds).toBeCloseTo(0.26);
  });

  test('carries on after an unfinished piece was aborted', () => {
    const webm = new WebmSound();
    webm.push(Uint8Array.from(file.slice(0, file.length - 4)));
    webm.abort();
    expect(webm.push(Uint8Array.from(cluster(9000, 0)))[0]!.startSeconds).toBe(9);
  });
});

const u32 = (value: number) => [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
const box = (type: string, ...data: number[]) => [...u32(data.length + 8), ...[...type].map((c) => c.charCodeAt(0)), ...data];
const full = (type: string, version: number, flags: number, ...data: number[]) =>
  box(type, version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255, ...data);
const moov = (timescale: number, defaultDuration: number, ...minf: number[]) =>
  box(
    'moov',
    ...box('trak', ...box('mdia', ...full('mdhd', 0, 0, ...u32(0), ...u32(0), ...u32(timescale), ...u32(0)), ...minf)),
    ...box('mvex', ...full('trex', 0, 0, ...u32(1), ...u32(1), ...u32(defaultDuration), ...u32(0), ...u32(0))),
  );
const fragment = (start: number[], durations: number[] | number, version = 0) => {
  const perSample = Array.isArray(durations);
  const samples = perSample ? durations.length : 2;
  const tfhd = perSample ? full('tfhd', 0, 0, ...u32(1)) : full('tfhd', 0, 0x8, ...u32(1), ...u32(durations));
  const trun = full('trun', 0, perSample ? 0x101 : 0x1, ...u32(samples), ...u32(0), ...(perSample ? durations.flatMap(u32) : []));
  return [...box('moof', ...box('traf', ...tfhd, ...full('tfdt', version, 0, ...start), ...trun)), ...box('mdat', 7, 7)];
};
const FTYP = box('ftyp', ...[...'iso6'].map((c) => c.charCodeAt(0)), ...u32(0));

describe('Mp4Sound', () => {
  const file = [...FTYP, ...moov(48000, 0), ...fragment(u32(0), [1024, 1024]), ...fragment(u32(48000), [1024, 2048])];

  test('finds the same pieces however the file arrives', () => {
    for (const size of [1, 13, file.length]) {
      const mp4 = new Mp4Sound();
      const pieces: SoundPiece[] = [];
      for (let at = 0; at < file.length; at += size) pieces.push(...mp4.push(Uint8Array.from(file.slice(at, at + size))));
      expect(pieces.map(({ startSeconds }) => startSeconds)).toEqual([0, 1]);
      expect(pieces[1]!.endSeconds).toBeCloseTo(1 + 3072 / 48000);
      expect([...pieces[1]!.init]).toEqual([...FTYP, ...moov(48000, 0)]);
      expect([...pieces[1]!.bytes]).toEqual(fragment(u32(48000), [1024, 2048]));
    }
  });

  test('refuses encrypted sound', () => {
    const minf = (entry: string) => box('minf', ...box('stbl', ...full('stsd', 0, 0, ...u32(1), ...box(entry, 0))));
    const read = (entry: string) => () => new Mp4Sound().push(Uint8Array.from([...FTYP, ...moov(48000, 0, ...minf(entry))]));
    expect(read('enca')).toThrow('encrypted');
    expect(read('mp4a')).not.toThrow();
  });

  test('reads 64-bit starts and default durations from the fragment or the header', () => {
    const fromFragment = new Mp4Sound().push(Uint8Array.from([...FTYP, ...moov(1000, 0), ...fragment([0, 0, 0, 1, 0, 0, 0, 0], 20, 1)]));
    expect(fromFragment[0]!.startSeconds).toBe(2 ** 32 / 1000);
    expect(fromFragment[0]!.endSeconds - fromFragment[0]!.startSeconds).toBeCloseTo(0.04);
    const trun = full('trun', 0, 0x1, ...u32(3), ...u32(0));
    const moof = box('moof', ...box('traf', ...full('tfhd', 0, 0, ...u32(1)), ...full('tfdt', 0, 0, ...u32(500)), ...trun));
    const fromHeader = new Mp4Sound().push(Uint8Array.from([...FTYP, ...moov(1000, 10), ...moof, ...box('mdat', 1)]));
    expect([fromHeader[0]!.startSeconds, fromHeader[0]!.endSeconds]).toEqual([0.5, 0.53]);
  });

  test('carries on after an unfinished piece was aborted', () => {
    const mp4 = new Mp4Sound();
    mp4.push(Uint8Array.from(file.slice(0, file.length - 3)));
    mp4.abort();
    expect(mp4.push(Uint8Array.from(fragment(u32(96000), [1024])))[0]!.startSeconds).toBe(2);
  });

  test('refuses a fragment that comes before its header', () => {
    expect(() => new Mp4Sound().push(Uint8Array.from(fragment(u32(0), [1024])))).toThrow();
  });
});

describe('Mp3Sound', () => {
  // MPEG-1 Layer III at 128 kbit/s and 44.1 kHz, 417 bytes; MPEG-2 at 64 kbit/s and 22.05 kHz, 208 bytes.
  const frame = (mark: number) => [0xff, 0xfb, 0x90, 0x00, ...Array<number>(413).fill(mark)];
  const half = (mark: number) => [0xff, 0xf3, 0x80, 0xc4, ...Array<number>(204).fill(mark)];
  const FULL = 1152 / 44100;

  test('times start at each part, and a frame cut between two parts belongs to the second', () => {
    const mp3 = new Mp3Sound();
    const [first] = mp3.push(Uint8Array.from([...frame(1), ...frame(2).slice(0, 200)]));
    expect([first!.startSeconds, first!.endSeconds]).toEqual([0, FULL]);
    expect([...first!.bytes]).toEqual(frame(1));
    const [second] = mp3.push(Uint8Array.from([...frame(2).slice(200), ...frame(3)]));
    expect(second!.startSeconds).toBe(0);
    expect(second!.endSeconds).toBeCloseTo(2 * FULL);
    expect([...second!.bytes]).toEqual([...frame(2), ...frame(3)]);
  });

  test('skips tags and anything else that is not a frame', () => {
    const tag = [0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 5, 9, 9, 9, 9, 9];
    const [piece] = new Mp3Sound().push(Uint8Array.from([...tag, 1, 2, 3, ...frame(1), ...half(2)]));
    expect(piece!.endSeconds).toBeCloseTo(FULL + 576 / 22050);
    expect([...piece!.bytes]).toEqual([...frame(1), ...half(2)]);
  });

  test('times run on through a whole file', () => {
    const file = new Mp3FileSound();
    file.push(Uint8Array.from(frame(1)));
    const [second] = file.push(Uint8Array.from([...frame(2), ...frame(3)]));
    expect(second!.startSeconds).toBeCloseTo(FULL);
    expect(second!.endSeconds).toBeCloseTo(3 * FULL);
  });

  test('carries on after an unfinished frame was aborted', () => {
    const mp3 = new Mp3Sound();
    expect(mp3.push(Uint8Array.from(frame(1).slice(0, 100)))).toEqual([]);
    mp3.abort();
    expect([...mp3.push(Uint8Array.from(frame(2)))[0]!.bytes]).toEqual(frame(2));
  });
});

describe('Mp4FileSound', () => {
  // AAC-LC at 44.1 kHz in stereo; three frames of 1 s, two in the first chunk and one in the second.
  const specific = [0x05, 2, 0x12, 0x10];
  const decoderConfig = [0x04, 13 + specific.length, 0x40, 0x15, ...Array<number>(11).fill(0), ...specific];
  const esds = full('esds', 0, 0, 0x03, 3 + decoderConfig.length, 0, 1, 0, ...decoderConfig);
  const mp4a = box('mp4a', ...Array<number>(28).fill(0), ...esds);
  const sizes = [2, 3, 4];
  const header = (offset: number) => {
    const stbl = box(
      'stbl',
      ...full('stsd', 0, 0, ...u32(1), ...mp4a),
      ...full('stts', 0, 0, ...u32(1), ...u32(3), ...u32(1000)),
      ...full('stsc', 0, 0, ...u32(1), ...u32(1), ...u32(2), ...u32(1)),
      ...full('stsz', 0, 0, ...u32(0), ...u32(3), ...sizes.flatMap(u32)),
      ...full('stco', 0, 0, ...u32(2), ...u32(offset), ...u32(offset + 5)),
    );
    const hdlr = full('hdlr', 0, 0, ...u32(0), ...[...'soun'].map((c) => c.charCodeAt(0)), ...Array<number>(13).fill(0));
    const mdhd = full('mdhd', 0, 0, ...u32(0), ...u32(0), ...u32(1000), ...u32(0));
    return [...FTYP, ...box('moov', ...box('trak', ...box('mdia', ...mdhd, ...hdlr, ...box('minf', ...stbl))))];
  };
  const start = header(0).length + 8;
  const data = [1, 1, 2, 2, 2, 3, 3, 3, 3];
  const file = [...header(start), ...box('mdat', ...data)];
  const adts = (size: number) => [0xff, 0xf1, 0x50, 0x80, ((size + 7) >> 3) & 0xff, (((size + 7) & 7) << 5) | 0x1f, 0xfc];

  test('turns the frames of a file into ADTS, with their times, however the file arrives', () => {
    for (const size of [1, 5, file.length]) {
      const mp4 = new Mp4FileSound();
      const pieces: SoundPiece[] = [];
      for (let at = 0; at < file.length; at += size) pieces.push(...mp4.push(Uint8Array.from(file.slice(at, at + size))));
      expect(pieces.map(({ startSeconds, endSeconds }) => [startSeconds, endSeconds])).toEqual([[0, 3]]);
      expect([...pieces[0]!.bytes]).toEqual([...adts(2), 1, 1, ...adts(3), 2, 2, 2, ...adts(4), 3, 3, 3, 3]);
    }
  });

  test('refuses a file whose sound comes before its header', () => {
    expect(() => new Mp4FileSound().push(Uint8Array.from([...FTYP, ...box('mdat', ...data)]))).toThrow();
  });
});

describe('ahead sites', () => {
  const covered = ['https://www.youtube.com/*', 'https://music.youtube.com/*'];

  test('asks about web pages, but not about sites that are read ahead anyway', () => {
    expect(siteToAsk('https://soundcloud.com/artist/track?in=x', covered)).toBe('https://soundcloud.com/*');
    expect(siteToAsk('http://127.0.0.1:8080/page', covered)).toBe('http://127.0.0.1/*');
    expect(siteToAsk('https://www.youtube.com/watch?v=x', covered)).toBeUndefined();
    expect(siteToAsk('chrome://extensions/', covered)).toBeUndefined();
    expect(siteToAsk(undefined, covered)).toBeUndefined();
  });

  test('reads ahead on allowed sites and in their frames, never twice where the manifest already does', () => {
    expect(aheadScripts([], covered)).toEqual([]);
    expect(aheadScripts(['chrome://favicon/*'], covered)).toEqual([]);
    const [reader, starter] = aheadScripts(['https://soundcloud.com/*', 'https://*/*'], covered);
    for (const script of [reader!, starter!]) {
      expect(script.matches).toEqual(['https://soundcloud.com/*', 'https://*/*']);
      expect(script.excludeMatches).toEqual(covered);
      expect(script.allFrames).toBe(true);
    }
    expect([reader!.js, reader!.world, reader!.runAt]).toEqual([['ahead-reader.js'], 'MAIN', 'document_start']);
    expect([starter!.js, starter!.world]).toEqual([['frame-starter.js'], undefined]);
  });
});

describe('choosePlayer', () => {
  const player = (currentSrc: string, state: 'playing' | 'paused' | 'ended', muted = false) => ({
    currentSrc,
    paused: state === 'paused',
    ended: state === 'ended',
    muted,
  });
  const isKnown = (stream: string) => stream.startsWith('known');
  const isAskedFor = ({ currentSrc }: { currentSrc: string }) => currentSrc.endsWith('asked for');

  test('follows the player that plays, not the first one on the page', () => {
    const next = player('known 2', 'playing');
    for (const state of ['paused', 'ended'] as const) {
      const old = player('known 1', state);
      expect(choosePlayer([old, next], isKnown, isAskedFor, old)).toBe(next);
    }
    expect(choosePlayer([player('known 1', 'playing', true), next], isKnown, isAskedFor, undefined)).toBe(next);
  });

  test('stays with the current player while two play', () => {
    const [first, second] = [player('known 1', 'playing'), player('known 2', 'playing')];
    expect(choosePlayer([first, second], isKnown, isAskedFor, second)).toBe(second);
    expect(choosePlayer([first, second], isKnown, isAskedFor, undefined)).toBe(first);
  });

  test('chooses none when only unknown sound is heard', () => {
    const old = player('known 1', 'paused');
    expect(choosePlayer([old, player('other', 'playing')], isKnown, isAskedFor, old)).toBeUndefined();
    expect(choosePlayer([old, player('other', 'playing', true)], isKnown, isAskedFor, old)).toBe(old);
  });

  test('when nothing plays, keeps the current player or else takes the first known one', () => {
    const [other, first, second] = [player('other', 'paused'), player('known 1', 'paused'), player('known 2', 'paused')];
    expect(choosePlayer([other, first, second], isKnown, isAskedFor, second)).toBe(second);
    expect(choosePlayer([other, first], isKnown, isAskedFor, second)).toBe(first);
    expect(choosePlayer([other, first], isKnown, isAskedFor, other)).toBe(first);
  });

  test('stays with a player that was heard before it was muted, and leaves previews alone', () => {
    const muted = player('known, asked for', 'playing', true);
    const preview = player('known', 'playing', true);
    expect(choosePlayer([preview, muted], isKnown, isAskedFor, muted)).toBe(muted);
    expect(choosePlayer([preview, muted], isKnown, isAskedFor, undefined)).toBe(muted);
    expect(choosePlayer([preview], isKnown, isAskedFor, preview)).toBeUndefined();
  });

  test('what is heard goes before a muted player, also when it cannot be read ahead', () => {
    const muted = player('known, asked for', 'playing', true);
    const heard = player('known', 'playing');
    expect(choosePlayer([muted, heard], isKnown, isAskedFor, muted)).toBe(heard);
    expect(choosePlayer([muted, player('other', 'playing')], isKnown, isAskedFor, muted)).toBeUndefined();
  });

  test('a muted player that is paused waits for its turn only if it was asked for', () => {
    const paused = player('known, asked for', 'paused', true);
    expect(choosePlayer([player('known', 'paused', true), paused], isKnown, isAskedFor, undefined)).toBe(paused);
    expect(choosePlayer([player('known', 'paused', true)], isKnown, isAskedFor, undefined)).toBeUndefined();
    const playing = player('known 2, asked for', 'playing', true);
    expect(choosePlayer([paused, playing], isKnown, isAskedFor, paused)).toBe(playing);
  });
});

test('the last words of a player that went silent are told from those of another one', () => {
  const phrase = (startSeconds: number, endSeconds: number) => ({ startSeconds, durationSeconds: endSeconds - startSeconds });
  expect(isLastPhraseOf(20, phrase(15, 20.6))).toBe(true);
  expect(isLastPhraseOf(20, phrase(20.1, 20.9))).toBe(false);
  // Another player that started at once, with the moment before its first word.
  expect(isLastPhraseOf(20, phrase(19.8, 23))).toBe(false);
});

test('a player takes over from one that counts no more than itself, but never with sound that continues', () => {
  const ranks: PlayerRank[] = [0, 1, 2];
  for (const rank of ranks) {
    for (const present of ranks) {
      expect(mayTakeOver({ rank, continues: false }, { rank: present })).toBe(rank >= present);
      expect(mayTakeOver({ rank, continues: true }, { rank: present })).toBe(false);
    }
  }
});

/** What the captioner makes of a line. Confident English by Cohere, unless told otherwise. */
type Outcome = Partial<Pick<Written, 'verdict' | 'languageFound'> & Pick<Written['result'], 'language' | 'model'>>;

describe('AheadListener', () => {
  const { Worker, OfflineAudioContext } = globalThis;
  afterAll(() => void Object.assign(globalThis, { Worker, OfflineAudioContext }));

  /**
   * Lines are named after their start. The captioner begins one version after the other, and waits for `finish` or `fail`.
   * The last step of a model runs to its end although it was interrupted, as without `stopsAtOnce`.
   */
  const listen = ({ stopsAtOnce = true } = {}) => {
    const worker = { onmessage: (_: { data: SpeechWorkerEvent }) => {}, postMessage() {}, terminate() {} };
    const sound = { numberOfChannels: 2, getChannelData: () => new Float32Array() };
    const newWorker = function () { return worker; };
    const newDecoder = function () { return { decodeAudioData: async () => sound }; };
    Object.assign(globalThis, { Worker: newWorker, OfflineAudioContext: newDecoder });

    let begun = Promise.withResolvers<{ text: string; finish: (outcome?: Outcome) => void; fail: (error: Error) => void }>();
    const version = async (text: string, segment: SpeechSegment, signal?: AbortSignal) => {
      const { promise, resolve, reject } = Promise.withResolvers<Outcome>();
      if (stopsAtOnce) signal?.addEventListener('abort', () => reject(signal.reason));
      begun.resolve({ text, finish: (outcome = {}) => resolve(outcome), fail: reject });
      const { language = 'en', model = 'cohere', verdict = 'confident', languageFound = false } = await promise;
      return { segment, result: { text, language, model }, verdict, languageFound };
    };
    const corrected: string[] = [];
    const captioner = {
      ...{ learnLanguage: async () => {}, split: async () => [], remember() {}, interrupt() {}, redetect() {} },
      correct: ({ result }: Written) => void corrected.push(result.text),
      write: (heard: SpeechSegment) => version(`first ${heard.startSeconds}`, heard),
      again: (heard: SpeechSegment, signal: AbortSignal) => version(`again ${heard.startSeconds}`, heard, signal),
      improve: async (written: Written, _: unknown, signal: AbortSignal) => {
        const { segment, result } = written;
        const { text } = (await version(`better ${segment.startSeconds}`, segment, signal)).result;
        return { ...written, result: { ...result, text } };
      },
    } as unknown as Captioner;
    const begin = async () => {
      const version = await begun.promise;
      begun = Promise.withResolvers();
      return version;
    };
    const finishAs = async (expected: string, outcome: Outcome) => {
      const { text, finish } = await begin();
      expect(text).toBe(expected);
      finish(outcome);
    };
    const finish = async (...texts: string[]) => {
      for (const text of texts) await finishAs(text, {});
    };

    const published: string[] = [];
    /** Those of the published ones that replace a line. */
    const replacing: string[] = [];
    const publish = (event: EngineEvent) => {
      if (event.type !== 'upcoming') return;
      const text = event.event.type === 'caption' ? event.event.caption.text : `skipped ${event.startSeconds}`;
      published.push(text);
      if (event.improved) replacing.push(text);
    };
    const voices = { identify: async () => [] } as unknown as Voices;
    let work = Promise.resolve();
    /** Waits for what the models do now, and for what comes of it. */
    const worked = () => work;
    const hooks = { withModels: (task: () => Promise<void>) => (work = task()), failed: (error: unknown) => void published.push(String(error)) };
    const listener = new AheadListener('song', captioner, voices, publish, hooks);
    const tell = (data: SpeechWorkerEvent) => worker.onmessage({ data });
    const speak = (...starts: number[]) => {
      const phrase = { samples: new Float32Array(), durationSeconds: 2, capped: false, detectedAt: 0 };
      for (const startSeconds of starts) tell({ type: 'speech', segment: { ...phrase, startSeconds } });
    };
    return { listener, begin, finish, finishAs, worked, published, replacing, corrected, tell, speak };
  };
  const HINDI: Outcome = { language: 'hi', model: 'turbo' };
  const HINDI_FOUND: Outcome = { ...HINDI, languageFound: true };

  test('writes every first version before it improves a line, also one that comes meanwhile', async () => {
    const { begin, finish, published, corrected, speak } = listen();
    speak(10, 12, 14);
    await finish('first 10', 'first 12', 'first 14');
    expect((await begin()).text).toBe('better 10');
    speak(16);
    await finish('first 16', 'better 10', 'better 12');
    expect((await begin()).text).toBe('better 14');
    expect(published).toEqual(['first 10', 'first 12', 'first 14', 'first 16', 'better 10', 'better 12']);
    expect(corrected).toEqual(['better 10', 'better 12']);
  });

  test('improves and sends nothing from before a skip', async () => {
    const { listener, begin, finish, published, corrected, tell, speak } = listen();
    const skipTo = (startSeconds: number) =>
      listener.hear({ stream: 'song', init: '', bytes: '', startSeconds, rank: 2, continues: false });
    skipTo(10);
    speak(0, 2);
    await finish('first 10', 'first 12');
    expect((await begin()).text).toBe('better 10');
    skipTo(20);
    tell({ type: 'abandoned' });
    speak(0, 2);
    await finish('first 20', 'first 22');
    expect((await begin()).text).toBe('better 20');
    expect(published).toEqual(['first 10', 'first 12', 'first 20', 'first 22']);

    speak(4);
    const old = await begin();
    expect(old.text).toBe('first 24');
    skipTo(30);
    tell({ type: 'abandoned' });
    speak(0, 2);
    old.finish();
    await finish('first 30', 'first 32');
    expect((await begin()).text).toBe('better 30');
    expect(corrected).toEqual([]);
    expect(published.slice(4)).toEqual(['first 30', 'first 32']);
  });

  test('improves nothing from before a new language search', async () => {
    const { listener, begin, finish, speak } = listen();
    speak(10, 12);
    await finish('first 10', 'first 12');
    expect((await begin()).text).toBe('better 10');
    listener.redetect();
    speak(14, 16);
    await finish('first 14', 'first 16');
    expect((await begin()).text).toBe('better 14');
  });

  test('reports an error of the improving once', async () => {
    const { listener, begin, finish, published, speak } = listen();
    speak(10, 12);
    await finish('first 10', 'first 12');
    (await begin()).fail(new Error('broken'));
    await listener.close();
    expect(published).toEqual(['first 10', 'first 12', 'Error: broken']);
  });

  test('stops improving when it is paused or closed', async () => {
    for (const stop of ['pause', 'close'] as const) {
      const { listener, begin, finish, published, speak } = listen();
      speak(10, 12);
      await finish('first 10', 'first 12');
      expect((await begin()).text).toBe('better 10');
      await listener[stop]();
      await listener.close();
      expect(published).toEqual(['first 10', 'first 12']);
    }
  });

  test('stays paused when sound arrives that was sent before the pause', () => {
    const { listener } = listen();
    const sound = { stream: 'song', init: '', bytes: '', startSeconds: 10, rank: 1 as const };
    listener.hear({ ...sound, continues: false });
    listener.pause();
    listener.hear({ ...sound, continues: true });
    expect(listener.active).toBe(false);
    listener.hear({ ...sound, continues: false });
    expect(listener.active).toBe(true);
  });

  test('drops better words that are finished after a pause', async () => {
    const { listener, begin, finish, published, corrected, speak } = listen({ stopsAtOnce: false });
    speak(10, 12);
    await finish('first 10', 'first 12');
    const old = await begin();
    listener.pause();
    old.finish();
    await listener.close();
    expect(published).toEqual(['first 10', 'first 12']);
    expect(corrected).toEqual([]);
  });

  test('writes the lines before again once the language is found, and never improves them in the wrong one', async () => {
    const { begin, finish, finishAs, published, replacing, corrected, speak } = listen();
    speak(10, 12, 14, 16, 18, 20);
    await finish('first 10');
    // While the language is a guess, Whisper also writes English.
    await finishAs('first 12', { model: 'turbo' });
    await finish('first 14');
    await finishAs('first 16', HINDI_FOUND);
    for (const text of ['first 18', 'first 20', 'again 10', 'again 12', 'again 14']) await finishAs(text, HINDI);
    // It still says that the language was found, which must not count twice.
    await finish('better 16');
    expect((await begin()).text).toBe('better 18');
    expect(published.slice(0, 6)).toEqual([10, 12, 14, 16, 18, 20].map((start) => `first ${start}`));
    expect(replacing).toEqual(['again 10', 'again 12', 'again 14', 'better 16']);
    expect(corrected).toEqual(['better 16']);
  });

  test('writes a new phrase before it goes on with the lines to write again', async () => {
    const { begin, finish, finishAs, published, speak } = listen();
    speak(10, 12, 14);
    await finish('first 10', 'first 12');
    await finishAs('first 14', HINDI_FOUND);
    for (const start of [16, 18]) {
      expect((await begin()).text).toBe('again 10');
      speak(start);
      await finishAs(`first ${start}`, HINDI);
    }
    for (const text of ['again 10', 'again 12']) await finishAs(text, HINDI);
    expect((await begin()).text).toBe('better 14');
    expect(published).toEqual(['first 10', 'first 12', 'first 14', 'first 16', 'first 18', 'again 10', 'again 12']);
  });

  test('writes nothing again when the speech really goes on in another language', async () => {
    const { begin, finish, finishAs, speak } = listen();
    speak(10, 12, 14);
    await finish('first 10', 'first 12');
    await finishAs('first 14', HINDI);
    await finish('better 10');
    expect((await begin()).text).toBe('better 12');
  });

  test('writes nothing again after a pause, a new language search or the end', async () => {
    for (const stop of ['pause', 'redetect', 'close'] as const) {
      for (const stopsAtOnce of [true, false]) {
        const { listener, begin, finish, finishAs, worked, published, speak } = listen({ stopsAtOnce });
        speak(10, 12, 14);
        await finish('first 10', 'first 12');
        await finishAs('first 14', HINDI_FOUND);
        const old = await begin();
        expect(old.text).toBe('again 10');
        const stopped = listener[stop]();
        old.finish(HINDI);
        await stopped;
        // Not `close`, which would hide that the others drop nothing.
        await worked();
        expect(published).toEqual(['first 10', 'first 12', 'first 14']);
      }
    }
  });

  test('takes wrong words back when the line gives none in the right language, but only if they were sent', async () => {
    const { begin, finish, finishAs, published, replacing, speak } = listen();
    speak(10, 12, 14, 16, 18, 20, 22);
    await finish('first 10', 'first 12');
    for (const text of ['first 14', 'first 16', 'first 18']) await finishAs(text, { verdict: 'rejected' });
    await finishAs('first 20', HINDI_FOUND);
    await finishAs('first 22', HINDI);
    const verdicts = { 10: 'rejected', 12: 'garbled', 14: 'rejected', 16: 'garbled', 18: 'confident' } as const;
    for (const [start, verdict] of Object.entries(verdicts)) await finishAs(`again ${start}`, { ...HINDI, verdict });
    expect((await begin()).text).toBe('better 20');
    expect(published).toEqual(['first 10', 'first 12', 'first 20', 'first 22', 'skipped 10', 'skipped 12', 'again 18']);
    expect(replacing).toEqual(['skipped 10', 'skipped 12', 'again 18']);
  });
});

describe('AheadPlan', () => {
  const piece = (startSeconds: number, endSeconds = startSeconds + 10, size = 1): SoundPiece => ({
    init: new Uint8Array(),
    bytes: new Uint8Array(size),
    startSeconds,
    endSeconds,
  });
  const planWith = (...starts: number[]) => {
    const plan = new AheadPlan();
    for (const start of starts) plan.add(piece(start));
    return plan;
  };
  const planned = (plan: AheadPlan, seconds: number) => {
    const starts: string[] = [];
    for (let next = plan.next(seconds); next; next = plan.next(seconds)) {
      starts.push((next.continues ? '+' : '') + next.piece.startSeconds);
    }
    return starts;
  };

  test('plans what is heard now and half a minute more, once', () => {
    const plan = planWith(20, 0, 10, 30, 40, 50);
    expect(planned(plan, 4)).toEqual(['0', '+10', '+20', '+30']);
    expect(planned(plan, 9)).toEqual([]);
    expect(planned(plan, 11)).toEqual(['+40']);
  });

  test('does not jump over sound that is missing', () => {
    const plan = planWith(0, 20);
    expect(planned(plan, 5)).toEqual(['0']);
    plan.add(piece(10));
    expect(planned(plan, 5)).toEqual(['+10', '+20']);
  });

  test('after a skip, only what was not captioned is planned again', () => {
    const plan = planWith(0, 10, 20, 100);
    planned(plan, 0);
    plan.captioned(14);
    expect(planned(plan, 101)).toEqual(['100']);
    expect(planned(plan, 2)).toEqual(['10', '+20']);
  });

  test('a late line of the place before a skip does not count for the new place', () => {
    const plan = planWith(140, 150, 160, 170, 290);
    expect(planned(plan, 291)).toEqual(['290']);
    expect(planned(plan, 150)).toEqual(['150', '+160', '+170']);
    plan.captioned(300);
    expect(planned(plan, 140)).toEqual(['140', '+150', '+160', '+170']);
  });

  test('a line that ends a moment after the last planned piece counts', () => {
    const plan = planWith(0, 10, 100);
    planned(plan, 0);
    plan.captioned(20.05);
    expect(planned(plan, 101)).toEqual(['100']);
    expect(planned(plan, 2)).toEqual([]);
  });

  test('gives the piece before a new start, for a clean first sound', () => {
    expect(planWith(0, 10).next(12)!.before!.startSeconds).toBe(0);
  });

  test('ignores the same sound in another quality', () => {
    const plan = planWith(0, 10);
    planned(plan, 0);
    plan.add(piece(0.02, 9.98));
    expect(planned(plan, 0)).toEqual([]);
    expect(plan.isAtEnd).toBe(true);
  });

  test('goes on after a piece that is shorter than the tolerance', () => {
    const plan = new AheadPlan();
    plan.add(piece(0, 0.05));
    expect(planned(plan, 0)).toEqual(['0']);
    plan.add(piece(0.05, 10));
    expect(planned(plan, 0)).toEqual(['+0.05']);
    expect(plan.coveredUntil(0)).toBe(10);
  });

  test('drops what is furthest from the viewer when too much is kept', () => {
    const plan = new AheadPlan();
    const kept = () => [0, 10, 20, 30, 40].filter((start) => plan.has(start + 5));
    for (const start of [0, 10, 20, 30, 40]) plan.add(piece(start, start + 10, 4 * 1024 * 1024));
    expect(kept()).toEqual([0, 10, 20, 30]);
    plan.viewerSeconds = 35;
    plan.add(piece(40, 50, 4 * 1024 * 1024));
    expect(kept()).toEqual([10, 20, 30, 40]);
  });
});

describe('Lead', () => {
  /** Plays on for this long, and returns when too little was in hand. */
  const thinAt = (lead: Lead, from: number, seconds: number, coveredUntil: (at: number) => number, durationAt = (_: number) => Infinity, isWhole = false) =>
    Array.from({ length: seconds * 4 + 1 }, (_, i) => from + i / 4).filter((at) => lead.isThin(at, coveredUntil(at), durationAt(at), isWhole));

  test('four seconds in hand are too little, seven are enough', () => {
    expect(thinAt(new Lead(), 0, 6, (at) => at + 4)[0]).toBe(3);
    expect(thinAt(new Lead(), 0, 60, (at) => at + 7)).toEqual([]);
  });

  test('waits for a player that fills up after a start or a skip', () => {
    const lead = new Lead();
    const fills = (from: number) => (at: number) => (at < from + 2 ? at + 1 : at + 20);
    expect(thinAt(lead, 0, 10, fills(0))).toEqual([]);
    lead.startAt(100);
    expect(thinAt(lead, 100, 10, fills(100))).toEqual([]);
  });

  test('once there was too little, it takes fifteen seconds in hand, also after a skip', () => {
    const lead = new Lead();
    expect(thinAt(lead, 0, 10, () => 12)[0]).toBe(7.25);
    lead.startAt(50);
    expect(lead.isThin(50, 64, Infinity, false)).toBe(true);
    expect(lead.isThin(50, 65, Infinity, false)).toBe(false);
  });

  test('a livestream that gets its sound in long parts does not go back and forth', () => {
    for (const part of [6, 10]) {
      const thin = thinAt(new Lead(), 0, 60, (at) => Math.floor(at / part) * part + part + 4);
      expect(thin.length).toBe((60 - thin[0]!) * 4 + 1);
    }
  });

  test('the end of a song is not too little', () => {
    expect(thinAt(new Lead(), 80, 10, () => 90, () => 90.5)).toEqual([]);
    expect(thinAt(new Lead(), 80, 10, () => 90, () => Infinity, true)).toEqual([]);
  });

  test('the end of a livestream whose duration grows is not the end of a song', () => {
    const downloaded = (at: number) => Math.floor(at / 2) * 2 + 4;
    expect(thinAt(new Lead(), 0, 20, downloaded, downloaded)[0]).toBe(3);
  });
});

describe('AheadFeeder', () => {
  const names = ['window', 'document', 'navigator', 'innerWidth', 'innerHeight', 'HTMLMediaElement', 'VTTCue'] as const;
  const before = Object.fromEntries(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  afterAll(() => {
    for (const name of names) {
      if (before[name]) Object.defineProperty(globalThis, name, before[name]);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  /** A page with one video of 640 x 360, whose sound comes in pieces of one second. */
  const open = (state: { muted?: boolean; loop?: boolean } = {}) => {
    const cues = new Set<{ startTime: number; onenter: () => void }>();
    const track = { cues, addCue: (cue: never) => cues.add(cue), removeCue: (cue: never) => cues.delete(cue) };
    const video = {
      ...{ paused: true, ended: false, muted: false, loop: false, seeking: false, playbackRate: 1, readyState: 4 },
      ...{ currentSrc: 'song', currentTime: 0, duration: Infinity },
      ...{ getBoundingClientRect: () => ({ left: 0, right: 640, top: 0, bottom: 360 }), addTextTrack: () => track },
      ...state,
    };
    const page = Object.assign(new EventTarget(), { querySelectorAll: () => [video] });
    const view: EventTarget & { top?: unknown } = new EventTarget();
    view.top = view;
    const userActivation = { isActive: false };
    const globals = {
      ...{ window: view, document: page, navigator: { userActivation }, innerWidth: 1280, innerHeight: 720 },
      HTMLMediaElement: { HAVE_CURRENT_DATA: 2 },
      VTTCue: class { constructor(readonly startTime: number, readonly endTime: number) {} },
    };
    for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

    const sent: AheadCommand[] = [];
    const entered: unknown[] = [];
    const readRange = () => Promise.reject(new Error('there are no files'));
    const shown: string[] = [];
    const show = (event: EngineEvent) => void (event.type === 'caption' && shown.push(event.caption.text));
    const feeder = new AheadFeeder((command) => sent.push(command), show, readRange, () => {}, (player) => entered.push(player));
    let downloaded = 0;
    const download = (until: number) => {
      for (; downloaded < until; downloaded++) {
        const piece = { init: new Uint8Array(), bytes: new Uint8Array(1), startSeconds: downloaded, endSeconds: downloaded + 1 };
        view.dispatchEvent(Object.assign(new Event('message'), { source: view, data: { earsight: 'sound', stream: 'song', piece } }));
      }
    };
    const happen = (type: string, change: Partial<typeof video> = {}) => {
      Object.assign(video, change);
      page.dispatchEvent(Object.defineProperty(new Event(type), 'target', { value: video }));
    };
    const play = () => happen('playing', { paused: false });
    /** Plays on to here with this much in hand. */
    const playTo = (seconds: number, inHand: number) => {
      while (video.currentTime < seconds) {
        download(video.currentTime + 0.25 + inHand);
        happen('timeupdate', { currentTime: video.currentTime + 0.25 });
      }
    };
    const line = (startSeconds: number, improved?: true, durationSeconds = 2) => {
      const caption = { text: `${improved ? 'better ' : ''}${startSeconds}`, uncertain: false, language: 'en', parts: [], startSeconds, durationSeconds, latencyMs: 0 };
      const event = { target: 'ui', type: 'caption', caption } as const;
      const endSeconds = startSeconds + durationSeconds;
      feeder.onUpcoming({ target: 'ui', type: 'upcoming', stream: 'song', startSeconds, endSeconds, event, ...(improved && { improved }) });
    };
    /** What was sent since the last time, pieces by their start. */
    const news = () =>
      sent.splice(0).map((command) => {
        if (command.type === 'ahead-sound') return `${command.continues ? '+' : ''}${command.startSeconds}`;
        return command.type === 'ahead-player' ? `rank ${command.rank}` : command.type;
      });
    return { feeder, video, cues, shown, entered, userActivation, download, happen, play, playTo, line, news };
  };

  test('goes live once when too little is in hand, forgets its lines, and reads ahead again from fifteen seconds on', () => {
    const { feeder, cues, download, play, playTo, line, news } = open();
    feeder.start();
    download(4);
    play();
    playTo(2.75, 3.5);
    line(1);
    line(3);
    expect(cues.size).toBe(2);
    expect(news()).not.toContain('ahead-pause');
    playTo(8, 3.5);
    expect(news()).toEqual(['ahead-pause']);
    expect(cues.size).toBe(0);
    line(8);
    expect(cues.size).toBe(0);
    download(22);
    expect(news()).toEqual([]);
    download(23);
    expect(news()).toEqual(['8', ...Array.from({ length: 14 }, (_, i) => `+${9 + i}`)]);
    line(9);
    expect(cues.size).toBe(1);
  });

  test('goes on with a player that is muted, also with little in hand, until it is heard again', () => {
    const { feeder, cues, download, happen, play, playTo, line, news } = open();
    feeder.start();
    download(6);
    play();
    line(4);
    playTo(1, 5);
    news();
    happen('volumechange', { muted: true });
    expect(news()).toEqual(['rank 1']);
    playTo(6, 3);
    expect(news()).toEqual(['+6', '+7', '+8']);
    expect(cues.size).toBe(1);
    happen('volumechange', { muted: false });
    expect(news()).toEqual(['rank 2', 'ahead-pause']);
  });

  test('reads a muted video only if it was there at the start or the viewer started it', () => {
    const readsAhead = (state: Parameters<typeof open>[0], isThere: boolean, clicks: boolean) => {
      const { feeder, video, entered, userActivation, download, play } = open(state);
      const { getBoundingClientRect } = video;
      if (!isThere) video.getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, bottom: 0 });
      feeder.start();
      Object.assign(video, { getBoundingClientRect });
      userActivation.isActive = clicks;
      download(20);
      play();
      expect(entered).toEqual(feeder.player ? [video] : []);
      return feeder.player === (video as unknown);
    };
    expect(readsAhead({ muted: true }, true, false)).toBe(true);
    expect(readsAhead({ muted: true }, false, true)).toBe(true);
    expect(readsAhead({ muted: true }, false, false)).toBe(false);
    expect(readsAhead({ muted: true, loop: true }, true, true)).toBe(false);
    expect(readsAhead({}, false, false)).toBe(true);
  });

  test('a line does not come again over the next video in the same player', () => {
    const { feeder, video, cues, shown, download, play, line } = open();
    feeder.start();
    download(20);
    play();
    line(0);
    const [cue] = cues;
    cue!.onenter();
    expect(shown).toEqual(['0']);
    video.currentSrc = 'next';
    cue!.onenter();
    expect(shown).toEqual(['0']);
  });

  test('a muted player that was refused is quiet until it is heard', () => {
    const { feeder, cues, download, happen, play, playTo, line, news } = open({ muted: true });
    feeder.start();
    download(20);
    play();
    line(4);
    news();
    feeder.onRefused({ target: 'ui', type: 'ahead-refused', stream: 'song', rank: 1 });
    playTo(2, 20);
    expect(news()).toEqual([]);
    expect(cues.size).toBe(0);
    expect(feeder.player).toBeUndefined();
    happen('volumechange', { muted: false });
    expect(news().slice(0, 3)).toEqual(['rank 2', '2', '+3']);
  });

  test('a paused player that was refused forgets its lines, and is captioned again once it plays', () => {
    const { feeder, cues, download, happen, play, line, news } = open();
    feeder.start();
    download(3);
    play();
    line(1);
    line(2);
    happen('timeupdate', { paused: true });
    expect(news()).toContain('rank 0');
    feeder.onRefused({ target: 'ui', type: 'ahead-refused', stream: 'song', rank: 0 });
    expect(news()).toEqual([]);
    expect(cues.size).toBe(0);
    play();
    expect(news()).toEqual(['rank 2', '0', '+1', '+2']);
  });

  test('a player that started while it was refused goes on', () => {
    const { feeder, download, play, news } = open();
    feeder.start();
    download(3);
    play();
    news();
    feeder.onRefused({ target: 'ui', type: 'ahead-refused', stream: 'song', rank: 0 });
    expect(news()).toEqual(['0', '+1', '+2']);
    feeder.onRefused({ target: 'ui', type: 'ahead-refused', stream: 'song', rank: 2 });
    expect(news()).toEqual([]);
    play();
    expect(news()).toEqual(['0', '+1', '+2']);
  });

  test('a line replaces its old cue, but not that of the line after it, however short it is', () => {
    const { feeder, cues, download, line } = open();
    const starts = () => [...cues].map(({ startTime }) => startTime);
    feeder.start();
    download(20);
    line(20);
    line(19.25, true, 0.75);
    expect(starts()).toEqual([19.5, 18.75]);
    line(20.25);
    expect(starts()).toEqual([18.75, 19.75]);
    // Its cue cannot begin before the video does.
    line(0, undefined, 0.375);
    line(0.125, undefined, 0.25);
    expect(starts()).toEqual([18.75, 19.75, 0]);
  });

  test('shows better words for a line that had none, unless it has begun', () => {
    const { feeder, video, cues, shown, download, happen, play, playTo, line, news } = open();
    const starts = () => [...cues].map(({ startTime }) => startTime);
    feeder.start();
    download(20);
    play();
    line(8);
    line(4, true);
    expect(starts()).toEqual([7.5, 3.5]);
    for (const cue of cues) cue.onenter();
    expect(shown).toEqual(['8', 'better 4']);

    // The sound after the last line is planned again after a skip, not that after the better one.
    news();
    happen('seeking', { currentTime: 100 });
    happen('seeking', { currentTime: 0 });
    expect(news().slice(0, 3)).toEqual(['ahead-pause', '10', '+11']);

    playTo(14, 10);
    for (const start of [10, 13, 14.5]) line(start, true);
    expect(starts()).toEqual([7.5, 3.5]);
    expect(shown).toHaveLength(2);
    line(15, true);
    expect(starts()).toEqual([7.5, 3.5, 14.5]);

    // While another video plays there, the line waits for this one.
    happen('timeupdate', { currentSrc: 'other' });
    line(12, true);
    expect(starts()).toEqual([]);
    happen('timeupdate', { currentSrc: 'song' });
    expect(video.currentTime).toBe(14);
    expect(starts()).toEqual([7.5, 3.5, 14.5, 11.5]);
  });
});

describe('AheadFile', () => {
  // MPEG-1 Layer III at 320 kbit/s and 44.1 kHz. The 16 MB that are kept last 7 minutes.
  const FRAME_BYTES = 1044;
  const FRAME_SECONDS = 1152 / 44100;
  const mp3 = (minutes: number) => {
    const file = new Uint8Array(Math.round((minutes * 60) / FRAME_SECONDS) * FRAME_BYTES);
    for (let at = 0; at < file.length; at += FRAME_BYTES) file.set([0xff, 0xfb, 0xe0, 0x00], at);
    return file;
  };
  const open = (content: Uint8Array) => {
    const plan = new AheadPlan();
    const starts: number[] = [];
    const file = new AheadFile(plan, async (start, length) => {
      starts.push(start);
      return {
        bytes: content.subarray(start, start + length).toBase64(),
        isLast: start + length >= content.length,
        type: 'audio/mpeg',
        address: 'https://example.com/song',
      };
    });
    /** Returns how many seconds are known ahead of the viewer once nothing more is read. */
    const watchAt = async (seconds: number) => {
      plan.viewerSeconds = seconds;
      while (await file.readOn());
      return plan.coveredUntil(seconds) - seconds;
    };
    return { plan, starts, file, watchAt };
  };

  test('reads about two minutes ahead, and on when the viewer moves', async () => {
    const { starts, file, watchAt } = open(mp3(6));
    for (const seconds of [0, 60, 200]) {
      const ahead = await watchAt(seconds);
      expect(ahead).toBeGreaterThanOrEqual(120);
      expect(ahead).toBeLessThan(150);
    }
    expect(file.isComplete).toBe(false);
    expect(await watchAt(300)).toBeCloseTo(60, 0);
    expect(file.isComplete).toBe(true);
    const read = starts.length;
    await watchAt(350);
    expect(starts).toHaveLength(read);
    expect(starts).toEqual([...new Set(starts)].sort((a, b) => a - b));
  });

  test('asks for one part at a time', async () => {
    const { starts, file } = open(mp3(1));
    const first = file.readOn();
    expect(await file.readOn()).toBe(false);
    expect(await first).toBe(true);
    expect(starts).toEqual([0]);
  });

  test('starts over when the viewer goes back to a part that was dropped', async () => {
    const { plan, starts, watchAt } = open(mp3(12));
    await watchAt(0);
    await watchAt(600);
    expect(plan.has(5)).toBe(false);
    const read = starts.length;
    await watchAt(500);
    expect(starts).toHaveLength(read);
    expect(await watchAt(5)).toBeGreaterThanOrEqual(120);
    expect(starts[read]).toBe(0);
  });

  test('refuses a file it cannot cut into pieces', async () => {
    const part = { bytes: '', isLast: true, type: 'audio/wav', address: 'https://example.com/song.wav' };
    await expect(new AheadFile(new AheadPlan(), async () => part).readOn()).rejects.toThrow('audio/wav');
  });
});

describe('partOf', () => {
  const answer = (status: number, headers: Record<string, string>, ...parts: number[][]) => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
      pull(controller) {
        const part = parts.shift();
        if (part) controller.enqueue(Uint8Array.from(part));
        else controller.close();
      },
      cancel: () => void (cancelled = true),
    });
    return { response: new Response(body, { status, headers }), wasCancelled: () => cancelled };
  };
  const bytesOf = ({ bytes }: { bytes: string }) => [...Uint8Array.fromBase64(bytes)];

  test('takes the range a server answers with', async () => {
    const middle = await partOf(answer(206, { 'content-range': 'bytes 4-6/9' }, [4, 5], [6]).response, 4, 3);
    expect([bytesOf(middle), middle.isLast]).toEqual([[4, 5, 6], false]);
    const last = await partOf(answer(206, { 'content-range': 'bytes 7-8/9' }, [7, 8]).response, 7, 3);
    expect([bytesOf(last), last.isLast]).toEqual([[7, 8], true]);
  });

  test('finds the end also when the range is hidden from the extension', async () => {
    const middle = await partOf(answer(206, { 'content-length': '3' }, [4, 5, 6]).response, 4, 3);
    expect([bytesOf(middle), middle.isLast]).toEqual([[4, 5, 6], false]);
    const last = await partOf(answer(206, { 'content-length': '2' }, [7, 8]).response, 7, 3);
    expect([bytesOf(last), last.isLast]).toEqual([[7, 8], true]);
  });

  test('skips to the range in a whole file, and does not download the rest', async () => {
    const { response, wasCancelled } = answer(200, { 'content-length': '9' }, [0, 1, 2], [3, 4], [5, 6, 7], [8]);
    const part = await partOf(response, 4, 2);
    expect([bytesOf(part), part.isLast]).toEqual([[4, 5], false]);
    expect(wasCancelled()).toBe(true);
  });

  test('refuses a live stream, which has no length', async () => {
    const { response, wasCancelled } = answer(200, {}, [0, 1, 2], [3, 4]);
    await expect(partOf(response, 0, 2)).rejects.toThrow('live stream');
    expect(wasCancelled()).toBe(true);
  });
});
