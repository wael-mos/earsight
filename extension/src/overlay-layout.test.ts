import { describe, expect, test } from 'bun:test';
import { captionSize } from './overlay-layout.ts';

describe('captionSize', () => {
  const size = (width: number, height: number, videoWidth = width, videoHeight = height) =>
    captionSize({ width, height }, { videoWidth, videoHeight }, 4.5);

  test('follows the height of a 16:9 picture as wide as the video', () => {
    expect(size(1280, 720)).toBeCloseTo(32.4);
    expect(size(640, 480)).toBeCloseTo(16.2);
    expect(size(320, 180)).toBe(16);
  });

  test('follows the width of an upright video', () => {
    expect(size(506, 900)).toBeCloseTo(22.77);
  });

  test('is not changed by an upright video in a wide player, a wide one in an upright player, or an upright window', () => {
    expect(size(1280, 720, 1080, 1920)).toBeCloseTo(32.4);
    expect(size(1080, 1920, 1920, 1080)).toBeCloseTo(27.34);
    expect(captionSize({ width: 1080, height: 1920 }, undefined, 4.5)).toBeCloseTo(27.34);
  });
});
