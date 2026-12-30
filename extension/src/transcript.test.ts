import { beforeEach, describe, expect, test } from 'bun:test';
import { fileName, PlayerLog, toSrt, toText, Transcript, type Line } from './transcript.ts';

const CLOCK = new Date(2026, 0, 2, 21, 5, 9).getTime();

const line = (text: string, more: Partial<Line> = {}): Line => ({
  video: 0,
  text,
  kind: 'words',
  uncertain: false,
  parts: [{ start: 0, speaker: 0 }],
  clock: CLOCK,
  ...more,
});

let transcript: Transcript;
const add = (...lines: Line[]) => lines.forEach((each) => transcript.add(each));
const texts = () => transcript.lines.map(({ text }) => text);

beforeEach(() => {
  transcript = new Transcript();
  transcript.startVideo('a', 'First song');
});

describe('Transcript', () => {
  test('goes on with a video it knows', () => {
    expect(transcript.startVideo('b', 'Advert')).toBe(1);
    expect(transcript.startVideo('a', 'First song')).toBe(0);
    expect(transcript.videos).toEqual(['First song', 'Advert']);
  });

  test('keeps 5,000 lines, and drops the oldest', () => {
    for (let i = 0; i < 5_002; i++) add(line(`line ${i}`, { at: i }));
    expect(transcript.lines).toHaveLength(5_000);
    expect(transcript.lines[0]!.text).toBe('line 2');
    expect(transcript.lines.at(-1)!.text).toBe('line 5001');
  });

  test('puts a repeated line in the place of the old one', () => {
    expect(transcript.add(line('one', { at: 1 }))).toBe(0);
    expect(transcript.add(line('two', { at: 5 }))).toBe(1);
    expect(transcript.add(line('one', { at: 1.1, clock: CLOCK + 9_000 }))).toBe(0);
    expect(texts()).toEqual(['one', 'two']);
    expect(transcript.lines[0]!.clock).toBe(CLOCK + 9_000);
  });

  test('keeps lines that differ in time, text, kind or video, or have no time', () => {
    transcript.startVideo('b', 'Second song');
    add(
      line('la', { at: 1 }),
      line('la', { at: 1.5 }),
      line('oh', { at: 1 }),
      line('la', { at: 1, kind: 'sound' }),
      line('la', { at: 1, video: 1 }),
      line('la'),
      line('la'),
    );
    expect(transcript.lines).toHaveLength(7);
  });
});

describe('search', () => {
  test('finds every Turkish i with every other', () => {
    add(line('Işık'), line('ışık'), line('İstanbul'), line('istanbul'), line('Ankara'));
    for (const query of ['ışık', 'IŞIK', 'isik', 'Işık']) expect(transcript.search(query)).toEqual([0, 1]);
    for (const query of ['istanbul', 'İSTANBUL', 'ISTANBUL', 'ıstanbul']) expect(transcript.search(query)).toEqual([2, 3]);
  });

  test('finds Arabic with and without vowel marks', () => {
    add(line('مَرْحَبًا بالعالم'), line('مرحبا'), line('شكرا'));
    expect(transcript.search('مرحبا')).toEqual([0, 1]);
    expect(transcript.search('مَرْحَبًا')).toEqual([0, 1]);
  });

  test('finds Japanese inside a line without spaces', () => {
    add(line('君が好きだと叫びたい'), line('ありがとう'));
    expect(transcript.search('好きだ')).toEqual([0]);
    expect(transcript.search('ありがとう')).toEqual([1]);
  });

  test('ignores accents and case, and finds nothing for an empty query', () => {
    add(line('Déjà vu'), line('Applause', { kind: 'sound' }), line('ΛΌΓΟΣ'));
    expect(transcript.search(' DEJA ')).toEqual([0]);
    expect(transcript.search('applause')).toEqual([1]);
    expect(transcript.search('λόγος')).toEqual([2]);
    expect(transcript.search('  ')).toEqual([]);
  });
});

describe('toText', () => {
  test('writes a heading per video, times, dashes, doubt, labels and gaps', () => {
    transcript.startVideo('b', 'Second song');
    add(
      line('Hello.', { at: 5.9 }),
      line('Hi. How are you?', { at: 65, parts: [{ start: 0, speaker: 1 }, { start: 4, speaker: 0 }] }),
      line('Fine', { at: 3_725, uncertain: true }),
      line('Other video', { at: 1, video: 1, parts: [{ start: 0, speaker: 1 }] }),
      line('music', { at: 3_730, kind: 'sound', parts: [] }),
      line('3 s not captioned', { kind: 'gap', parts: [] }),
      line('Who?', { parts: [{ start: 0, speaker: undefined }] }),
    );
    expect(toText(transcript)).toBe(`First song

0:05 Hello.
1:05 - Hi. - How are you?
1:02:05 Fine (?)
1:02:10 [music]
(21:05:09) [3 s not captioned]
(21:05:09) Who?

Second song

0:01 Other video
`);
  });

  test('is empty without lines', () => {
    expect(toText(transcript)).toBe('');
  });
});

describe('toSrt', () => {
  test('writes five lines, sorted and without overlaps', () => {
    add(
      line('Second', { at: 3, end: 6 }),
      line('First', { at: 1.25, end: 2.5 }),
      line('Yes. No.', { at: 5, end: 7, parts: [{ start: 0, speaker: 0 }, { start: 5, speaker: 1 }] }),
      line('applause', { at: 8, end: 9, kind: 'sound', parts: [] }),
      line('Last', { at: 3_661.001, end: 3_662, uncertain: true }),
    );
    expect(toSrt(transcript, 0)).toEqual({
      text: `1
00:00:01,250 --> 00:00:02,500
First

2
00:00:03,000 --> 00:00:05,000
Second

3
00:00:05,000 --> 00:00:07,000
- Yes.
- No.

4
00:00:08,000 --> 00:00:09,000
[applause]

5
01:01:01,001 --> 01:01:02,000
Last (?)
`,
      leftOut: 0,
    });
  });

  test('leaves out and counts lines without a time, and those of other videos without counting them', () => {
    transcript.startVideo('b', 'Second song');
    add(line('Known', { at: 1, end: 2 }), line('Unknown'), line('No end', { at: 3 }), line('Other', { video: 1 }));
    expect(toSrt(transcript, 0)).toEqual({ text: '1\n00:00:01,000 --> 00:00:02,000\nKnown\n', leftOut: 2 });
  });

  test('shows lines that start together as one', () => {
    add(line('music', { at: 1, end: 5, kind: 'sound', parts: [] }), line('Hello', { at: 1, end: 2 }));
    expect(toSrt(transcript, 0).text).toBe('1\n00:00:01,000 --> 00:00:05,000\n[music]\nHello\n');
  });

  test('is empty without lines', () => {
    expect(toSrt(transcript, 0)).toEqual({ text: '', leftOut: 0 });
  });
});

describe('fileName', () => {
  test('keeps letters of every script, digits, spaces and dashes', () => {
    expect(fileName('AC/DC: Live – 1991 | "HD"', 'srt')).toBe('ACDC Live - 1991 HD.srt');
    expect(fileName('İstanbul हिन्दी 日本語', 'txt')).toBe('İstanbul हिन्दी 日本語.txt');
  });

  test('is never empty or too long', () => {
    expect(fileName('???/\\:*"<>|', 'srt')).toBe('captions.srt');
    expect(fileName('', 'txt')).toBe('captions.txt');
    expect(fileName('a'.repeat(200), 'txt')).toBe(`${'a'.repeat(80)}.txt`);
  });
});

describe('PlayerLog', () => {
  let log: PlayerLog;
  /** Where a phrase of two seconds was said. */
  const at = (seconds: number, now = seconds + 2) => log.spanOf(CLOCK + seconds * 1000, 2, CLOCK + now * 1000);
  const note = (seconds: number, video: number, time: number, rate = 1, heard = true) =>
    log.note(CLOCK + seconds * 1000, video, time, rate, heard);

  beforeEach(() => {
    log = new PlayerLog();
  });

  test('follows play, pause and speed 2', () => {
    note(0, 0, 10);
    note(4, 0, 14, 1, false);
    note(10, 0, 14, 2);
    expect(at(1)).toEqual({ video: 0, at: 11, end: 13 });
    expect(at(13)).toEqual({ video: 0, at: 20, end: 24 });
  });

  test('knows no place for what was said while the player was not heard, as by a player in a frame', () => {
    note(0, 0, 10);
    note(4, 0, 14, 1, false);
    expect(at(6)).toBeUndefined();
  });

  test('begins with the player when the sound of the phrase began just before it', () => {
    note(0, 0, 14, 1, false);
    note(5.5, 0, 14);
    expect(at(5)).toEqual({ video: 0, at: 14, end: 15.5 });
  });

  test('begins anew at a jump', () => {
    note(0, 0, 10);
    note(5, 0, 100);
    expect(at(4, 7)).toMatchObject({ at: 14 });
    expect(at(6)).toMatchObject({ at: 101 });
  });

  test('names the video that was heard, not the one that plays when the line is finished', () => {
    note(0, 0, 200);
    note(5, 1, 0);
    expect(at(3, 8)).toMatchObject({ video: 0, at: 203 });
    expect(at(8)).toMatchObject({ video: 1, at: 3 });
  });

  test('knows nothing before the first note, or of more than a minute ago', () => {
    expect(at(0)).toBeUndefined();
    note(0, 0, 0);
    expect(at(-3)).toBeUndefined();
    note(50, 0, 50);
    note(100, 0, 100);
    expect(at(39, 100)).toBeUndefined();
    expect(at(41, 100)).toMatchObject({ at: 41 });
    // It played on without any change.
    expect(at(500)).toMatchObject({ at: 500 });
  });
});
