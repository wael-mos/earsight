import { describe, expect, test } from 'bun:test';
import { playerState } from './player-state.ts';

const player = (overrides: { paused?: boolean; ended?: boolean; muted?: boolean } = {}) => ({
  paused: false,
  ended: false,
  muted: false,
  ...overrides,
});

describe('playerState', () => {
  test('follows the player that was heard', () => {
    const playing = player();
    expect(playerState([playing], playing)).toBe('playing');
    const paused = player({ paused: true });
    expect(playerState([paused], paused)).toBe('paused');
  });

  test('is not paused at the end', () => {
    const ended = player({ paused: true, ended: true });
    expect(playerState([ended], ended)).toBe('gone');
  });

  test('does not count a muted player as heard, but can still see it paused', () => {
    const muted = player({ muted: true });
    expect(playerState([muted], muted)).toBe('gone');
    const pausedLater = player({ muted: true, paused: true });
    expect(playerState([pausedLater], pausedLater)).toBe('paused');
  });

  test('follows a muted player while it is read ahead', () => {
    const muted = player({ muted: true });
    expect(playerState([muted, player({ muted: true })], undefined, muted)).toBe('playing');
    expect(playerState([muted, player({ paused: true })], undefined, muted)).toBe('playing');
    const paused = player({ muted: true, paused: true });
    expect(playerState([paused], paused, paused)).toBe('paused');
    expect(playerState([paused], undefined, paused)).toBe('gone');
  });

  test('with two players, one that is heard counts more than one that is paused', () => {
    const paused = player({ paused: true });
    expect(playerState([paused, player()], paused)).toBe('playing');
    expect(playerState([paused, player({ muted: true })], paused)).toBe('paused');
    expect(playerState([paused, player({ ended: true })], undefined)).toBe('gone');
  });

  test('is gone without players, and when the one that was heard has left the page', () => {
    expect(playerState([], undefined)).toBe('gone');
    expect(playerState([], player({ paused: true }))).toBe('gone');
  });
});
