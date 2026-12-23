import { describe, expect, test } from 'bun:test';
import { TokenPicker } from './token-picker.ts';

// Tokens 0 to 3 are text, 4 ends the text, 5 to 7 are special, and 8 to 11 are timestamps.
const picker = new TokenPicker({
  eos_token_id: 4,
  no_timestamps_token_id: 7,
  suppress_tokens: [3],
  begin_suppress_tokens: [2],
});

function pick(scores: Record<number, number>, previous: number[]): number {
  const logits = new Float32Array(12).fill(-20);
  for (const [token, score] of Object.entries(scores)) logits[Number(token)] = score;
  return picker.pick(logits, previous).token;
}

describe('TokenPicker', () => {
  test('ends the phrase when the timestamps together beat the best word', () => {
    expect(pick({ 0: 2, 9: 1.4, 10: 1.5, 11: 1.4 }, [0])).toBe(10);
    expect(pick({ 0: 2, 10: 1.5 }, [0])).toBe(0);
  });

  test('a closing timestamp is followed by a timestamp that does not go back, or the end', () => {
    expect(pick({ 0: 9, 9: 8, 10: 3 }, [0, 10])).toBe(10);
    expect(pick({ 0: 9, 4: 5, 10: 3 }, [0, 10])).toBe(4);
  });

  test('an opening timestamp is followed by text', () => {
    expect(pick({ 0: 1, 11: 9 }, [0, 10, 10])).toBe(0);
    expect(pick({ 0: 1, 11: 9 }, [])).toBe(0);
  });

  test('never picks suppressed tokens', () => {
    expect(pick({ 1: 1, 2: 5, 3: 9, 6: 9 }, [])).toBe(1);
    expect(pick({ 1: 1, 2: 5, 3: 9, 6: 9 }, [0])).toBe(2);
  });
});
