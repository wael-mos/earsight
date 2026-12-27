import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { HeldTimers } from './held-timers.ts';

describe('HeldTimers', () => {
  let ran: string[];
  let timers: HeldTimers;
  const run = (name: string, ms: number) => timers.run(() => ran.push(name), ms);

  beforeEach(() => {
    jest.useFakeTimers();
    ran = [];
    timers = new HeldTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  test('run nothing while held, and go on with the time left', () => {
    run('page', 5_000);
    jest.advanceTimersByTime(2_000);
    timers.hold(true);
    jest.advanceTimersByTime(60_000);
    expect(ran).toEqual([]);
    timers.hold(false);
    jest.advanceTimersByTime(2_900);
    expect(ran).toEqual([]);
    jest.advanceTimersByTime(200);
    expect(ran).toEqual(['page']);
  });

  test('leave at least a second, and keep the time between two', () => {
    run('second page', 2_000);
    run('third page', 2_500);
    jest.advanceTimersByTime(1_900);
    timers.hold(true);
    timers.hold(false);
    jest.advanceTimersByTime(900);
    expect(ran).toEqual([]);
    jest.advanceTimersByTime(200);
    expect(ran).toEqual(['second page']);
    jest.advanceTimersByTime(500);
    expect(ran).toEqual(['second page', 'third page']);
  });

  test('start a new one only after the hold', () => {
    timers.hold(true);
    run('page', 3_000);
    jest.advanceTimersByTime(60_000);
    expect(ran).toEqual([]);
    timers.hold(false);
    jest.advanceTimersByTime(2_900);
    expect(ran).toEqual([]);
    jest.advanceTimersByTime(200);
    expect(ran).toEqual(['page']);
  });

  test('run nothing that was cleared, held or not', () => {
    run('running', 1_000);
    timers.clear();
    timers.hold(true);
    run('held', 1_000);
    timers.clear();
    timers.hold(false);
    jest.advanceTimersByTime(60_000);
    expect(ran).toEqual([]);
  });
});
