import { describe, expect, test } from 'bun:test';
import { Captioner } from './captioner.ts';
import { cutLike, soundAfter } from './later-sound.ts';
import type { SpeechSegment } from './messages.ts';
import { SAMPLE_RATE } from './recent-audio.ts';
import type { TranscribeRequest, Transcription } from './transcriber.ts';

const phrase = (startSeconds: number, durationSeconds: number, more: Partial<SpeechSegment> = {}): SpeechSegment => ({
  samples: new Float32Array(Math.round(durationSeconds * SAMPLE_RATE)).fill(1),
  startSeconds,
  durationSeconds,
  capped: false,
  detectedAt: 0,
  ...more,
});

describe('cutLike', () => {
  const cut = (pieces: string[], like: string) => {
    const detokenize = (tokens: number[]) => tokens.map((token) => pieces[token]).join('');
    return pieces.slice(0, cutLike([...pieces.keys()], detokenize, like)).join('').trim();
  };

  test('leaves out the words of the later sound', () => {
    expect(cut([' Hold', ' me', ' clo', 'ser', '.', ' Tiny', ' dan', 'cer', '.'], 'hold me closer')).toBe('Hold me closer.');
  });

  test('keeps a corrected word', () => {
    expect(cut([' We', ' danced', ' all', ' night', ' and', ' day'], 'We dance all night')).toBe('We danced all night');
  });

  test('counts repeated words', () => {
    expect(cut([' Na', ' na', ' na', ' na', ' na', ' na'], 'Na, na, na!')).toBe('Na na na');
  });

  test('stops before a later line that repeats the phrase', () => {
    expect(cut([' I', ' love', ' you', '.', ' I', ' love', ' you', '.'], 'I love you')).toBe('I love you.');
  });

  test('keeps the longer of two equally good cuts, and never ends inside a word', () => {
    expect(cut([' one', ' two', ' thir', 'teen', ' four'], 'one two three')).toBe('one two thirteen');
    expect(cut([' don', "'", 't', ' go'], 'don')).toBe("don't");
  });

  test('keeps nothing when no word fits', () => {
    expect(cut([' four', ' five'], '')).toBe('');
  });

  test('cuts between characters where there are no spaces', () => {
    expect(cut(['君', 'が', '好き', 'だ', '。', '夜', '空'], '君が好きだ')).toBe('君が好きだ。');
  });
});

describe('soundAfter', () => {
  const after = async (following: SpeechSegment[]) => {
    const cleaned: number[] = [];
    const sound = await soundAfter(phrase(0, 1), following, async (next) => {
      cleaned.push(next.startSeconds);
      return next;
    });
    return { seconds: sound && sound.length / SAMPLE_RATE, cleaned };
  };

  test('leaves out weak phrases and cuts the last one short, with the pauses counted', async () => {
    const following = [phrase(1.2, 1), phrase(2.2, 0.3, { weak: true }), phrase(2.5, 5)];
    expect(await after(following)).toEqual({ seconds: 4, cleaned: [1.2, 2.5] });
    expect(await after(following.slice(0, 2))).toEqual({ seconds: 1.2, cleaned: [1.2] });
  });

  test('ends at a long gap', async () => {
    expect(await after([phrase(3.5, 1)])).toEqual({ seconds: undefined, cleaned: [] });
  });

  test('does not clean phrases beyond the 4 s', async () => {
    expect(await after([phrase(1, 4), phrase(5, 1)])).toEqual({ seconds: 4, cleaned: [1] });
    expect(await after([phrase(1, 3.5), phrase(5, 1)])).toEqual({ seconds: 3.5, cleaned: [1] });
  });
});

describe('Captioner.improve', () => {
  const MUSIC = 1;
  const VOICE = 2;

  /** Cohere writes the given texts in turn. */
  const captionerFor = (...texts: string[]) => {
    const requests: TranscribeRequest[] = [];
    const cleaned: number[] = [];
    const transcribe = async (request: TranscribeRequest): Promise<Transcription> => {
      requests.push(request);
      return {
        text: texts[requests.length - 1]!,
        segments: undefined,
        tokens: [requests.length],
        givesHint: false,
        language: request.language,
        languageProbability: 1,
        averageLogProbability: -0.1,
        doubtBelow: -0.2,
        noSpeechProbability: undefined,
      };
    };
    const musicRemover = {
      clean: async (heard: SpeechSegment) => {
        cleaned.push(heard.startSeconds);
        return { ...heard, samples: heard.samples.map(() => VOICE) };
      },
    };
    const cohere = { transcribe, release: async () => undefined };
    const captioner = new Captioner({ cohere }, musicRemover, { model: 'cohere', language: 'en' });
    return { captioner, requests, cleaned };
  };

  test('writes a remembered phrase again with the later sound, and cleans every phrase once', async () => {
    const { captioner, requests, cleaned } = captionerFor('one', 'too', 'two', 'three');
    const [first, second, third] = [phrase(0, 1), phrase(1, 1), phrase(2, 1)];
    const before = await captioner.write(first);
    captioner.remember(before, before.verdict);

    const written = await captioner.write(second);
    captioner.remember(written, written.verdict);
    const { signal } = new AbortController();
    const improved = await captioner.improve(written, [third], signal);
    expect(requests[2]!.signal).toBe(signal);
    expect(improved).toMatchObject({ segment: written.segment, verdict: 'confident', result: { text: 'two', model: 'cohere' } });
    expect(requests[1]!.earlier!.tokens).toEqual([1]);
    expect(requests[2]!.earlier).toEqual(requests[1]!.earlier);
    expect(requests[2]).toMatchObject({ durationSeconds: 2, keepLike: 'too' });
    expect(requests[2]!.samples).toEqual(new Float32Array(2 * SAMPLE_RATE).fill(VOICE));

    await captioner.write(third);
    expect(cleaned).toEqual([0, 1, 2]);
    expect(third.samples[0]).toBe(MUSIC);
  });

  test('does not try again without the phrases before it once it was interrupted', async () => {
    const { captioner, requests } = captionerFor('one', '');
    const before = await captioner.write(phrase(0, 1));
    captioner.remember(before, before.verdict);
    const signal = AbortSignal.abort();
    await expect(captioner.transcribe(phrase(1, 1), { language: 'en', probability: 1 }, signal)).rejects.toBe(signal.reason);
    expect(requests).toHaveLength(2);
  });

  test('is captioned after the corrected words of the phrases before it', async () => {
    const { captioner, requests } = captionerFor('won', 'too', 'one', 'two');
    const [first, second, third] = [phrase(0, 1), phrase(1, 1), phrase(2, 1)];
    const versions = [];
    for (const heard of [first, second]) {
      const written = await captioner.write(heard);
      captioner.remember(written, written.verdict);
      versions.push(written);
    }
    captioner.correct((await captioner.improve(versions[0]!, [second, third]))!);
    const improved = await captioner.improve(versions[1]!, [third]);
    expect(requests.map(({ earlier }) => earlier?.tokens)).toEqual([undefined, [1], undefined, [3]]);
    expect(improved!.result.earlier).toBe(requests[3]!.earlier);
  });

  test('is captioned after nothing if the first version was thrown away after the phrases before it', async () => {
    const { captioner, requests } = captionerFor('one', '', 'too', 'two');
    const before = await captioner.write(phrase(0, 1));
    captioner.remember(before, before.verdict);
    const written = await captioner.write(phrase(1, 1));
    await captioner.improve(written, [phrase(2, 1)]);
    expect(requests.map(({ earlier }) => earlier?.tokens)).toEqual([undefined, [1], undefined, undefined]);
  });

  test('gives nothing when the first version or the second one is unusable, or nothing follows', async () => {
    const following = [phrase(1, 1)];
    const rejected = captionerFor('');
    expect(await rejected.captioner.improve(await rejected.captioner.write(phrase(0, 1)), following)).toBeUndefined();
    expect(rejected.requests).toHaveLength(1);

    const worse = captionerFor('one', '');
    const written = await worse.captioner.write(phrase(0, 1));
    expect(await worse.captioner.improve(written, [])).toBeUndefined();
    expect(worse.requests).toHaveLength(1);
    expect(await worse.captioner.improve(written, following)).toBeUndefined();
    expect(worse.requests).toHaveLength(2);
  });

  test('listens for the voices of a remembered phrase after the phrases before it', async () => {
    const { captioner, requests } = captionerFor('one', 'Two. Tree.', 'Two. Three.', 'Two.');
    const before = await captioner.write(phrase(0, 1));
    captioner.remember(before, before.verdict);
    const written = await captioner.write(phrase(1, 1));
    captioner.remember(written, written.verdict);

    const improved = await captioner.improve(written, [phrase(2, 1)]);
    const turns = [0, 0.5].map((startSeconds, speaker) => ({ startSeconds, speaker }));
    const parts = await captioner.split(improved!, turns, new AbortController().signal);
    expect(parts).toEqual([{ start: 0, speaker: 0 }, { start: 5, speaker: 1 }]);
    expect(requests[3]!.durationSeconds).toBe(0.5);
    expect(requests[3]!.earlier).toEqual(requests[1]!.earlier);
    await expect(captioner.split(improved!, turns, AbortSignal.abort(new Error('skipped')))).rejects.toThrow('skipped');
    expect(requests).toHaveLength(4);
  });

  test('does not call Cohere once it is aborted', async () => {
    const { captioner, requests } = captionerFor('one', 'two');
    const written = await captioner.write(phrase(0, 1));
    const reason = new Error('skipped');
    await expect(captioner.improve(written, [phrase(1, 1)], AbortSignal.abort(reason))).rejects.toBe(reason);
    expect(requests).toHaveLength(1);
  });
});
