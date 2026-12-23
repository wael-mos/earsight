import { describe, expect, test } from 'bun:test';
import { AheadPlan } from './ahead-plan.ts';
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

describe('AheadPlan', () => {
  const piece = (startSeconds: number, endSeconds = startSeconds + 10): SoundPiece => ({
    init: new Uint8Array(),
    bytes: new Uint8Array(1),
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
});
