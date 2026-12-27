import { afterAll, describe, expect, test } from 'bun:test';
import { choosePlayer } from './ahead-feeder.ts';
import { AheadFile, partOf } from './ahead-file.ts';
import { AheadListener, mayTakeOver } from './ahead-listener.ts';
import { AheadPlan } from './ahead-plan.ts';
import { aheadScripts, siteToAsk } from './ahead-sites.ts';
import type { Captioner, Written } from './captioner.ts';
import type { EngineEvent, SpeechSegment, SpeechWorkerEvent } from './messages.ts';
import { Mp3FileSound, Mp3Sound } from './mp3-sound.ts';
import { Mp4FileSound } from './mp4-file-sound.ts';
import { Mp4Sound } from './mp4-sound.ts';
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

  test('follows the player that plays, not the first one on the page', () => {
    const next = player('known 2', 'playing');
    for (const state of ['paused', 'ended'] as const) {
      const old = player('known 1', state);
      expect(choosePlayer([old, next], isKnown, old)).toBe(next);
    }
    expect(choosePlayer([player('known 1', 'playing', true), next], isKnown, undefined)).toBe(next);
  });

  test('stays with the current player while two play', () => {
    const [first, second] = [player('known 1', 'playing'), player('known 2', 'playing')];
    expect(choosePlayer([first, second], isKnown, second)).toBe(second);
    expect(choosePlayer([first, second], isKnown, undefined)).toBe(first);
  });

  test('chooses none when only unknown sound is heard', () => {
    const old = player('known 1', 'paused');
    expect(choosePlayer([old, player('other', 'playing')], isKnown, old)).toBeUndefined();
    expect(choosePlayer([old, player('other', 'playing', true)], isKnown, old)).toBe(old);
  });

  test('when nothing plays, keeps the current player or else takes the first known one', () => {
    const [other, first, second] = [player('other', 'paused'), player('known 1', 'paused'), player('known 2', 'paused')];
    expect(choosePlayer([other, first, second], isKnown, second)).toBe(second);
    expect(choosePlayer([other, first], isKnown, second)).toBe(first);
    expect(choosePlayer([other, first], isKnown, other)).toBe(first);
  });
});

test('a player takes over when it starts, or when the present one does not play', () => {
  const start = (playing: boolean) => ({ playing, continues: false });
  expect(mayTakeOver(start(false), { playing: true })).toBe(false);
  expect(mayTakeOver(start(false), { playing: false })).toBe(true);
  expect(mayTakeOver(start(true), { playing: true })).toBe(true);
  expect(mayTakeOver({ playing: true, continues: true }, { playing: false })).toBe(false);
});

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

    let begun = Promise.withResolvers<{ text: string; finish: () => void; fail: (error: Error) => void }>();
    const version = async (text: string, segment: SpeechSegment, signal?: AbortSignal) => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      if (stopsAtOnce) signal?.addEventListener('abort', () => reject(signal.reason));
      begun.resolve({ text, finish: resolve, fail: reject });
      await promise;
      return { segment, result: { text }, verdict: 'confident' };
    };
    const corrected: string[] = [];
    const captioner = {
      ...{ learnLanguage: async () => {}, split: async () => [], remember() {}, interrupt() {}, redetect() {} },
      correct: ({ result }: Written) => void corrected.push(result.text),
      write: (heard: SpeechSegment) => version(`first ${heard.startSeconds}`, heard),
      improve: ({ segment }: Written, _: unknown, signal: AbortSignal) => version(`better ${segment.startSeconds}`, segment, signal),
    } as unknown as Captioner;
    const begin = async () => {
      const version = await begun.promise;
      begun = Promise.withResolvers();
      return version;
    };
    const finish = async (...texts: string[]) => {
      for (const expected of texts) {
        const { text, finish } = await begin();
        expect(text).toBe(expected);
        finish();
      }
    };

    const published: string[] = [];
    const publish = (event: EngineEvent) =>
      void (event.type === 'upcoming' && event.event.type === 'caption' && published.push(event.event.caption.text));
    const voices = { identify: async () => [] } as unknown as Voices;
    const hooks = { withModels: (task: () => Promise<void>) => task(), failed: (error: unknown) => void published.push(String(error)) };
    const listener = new AheadListener('song', captioner, voices, publish, hooks);
    const tell = (data: SpeechWorkerEvent) => worker.onmessage({ data });
    const speak = (...starts: number[]) => {
      const phrase = { samples: new Float32Array(), durationSeconds: 2, capped: false, detectedAt: 0 };
      for (const startSeconds of starts) tell({ type: 'speech', segment: { ...phrase, startSeconds } });
    };
    return { listener, begin, finish, published, corrected, tell, speak };
  };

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

  test('improves nothing from before a skip', async () => {
    const { listener, begin, finish, published, corrected, tell, speak } = listen();
    const skipTo = (startSeconds: number) =>
      listener.hear({ stream: 'song', init: '', bytes: '', startSeconds, playing: true, continues: false });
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
