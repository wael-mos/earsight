import { expect, test } from 'bun:test';
import { externalizeWeights } from './onnx-weights.ts';

const varint = (value: number): number[] =>
  value < 128 ? [value] : [(value % 128) | 0x80, ...varint(Math.floor(value / 128))];
const field = (number: number, body: number[]) => [...varint(number * 8 + 2), ...varint(body.length), ...body];
const text = (value: string) => [...new TextEncoder().encode(value)];

const header = (name: string, size: number) => [0x08, ...varint(size), 0x10, 2, ...field(8, text(name))];
const inline = (name: string, raw: number[]) => [...header(name, raw.length), ...field(9, raw)];
const external = (name: string, offset: number, size: number) => {
  const entry = (key: string, value: string) => field(13, [...field(1, text(key)), ...field(2, text(value))]);
  return [
    ...header(name, size),
    ...entry('location', 'weights'),
    ...entry('offset', String(offset)),
    ...entry('length', String(size)),
    ...[0x70, 1],
  ];
};

test('large top-level weights become references into the original file', () => {
  const weight = new Array<number>(5000).fill(7);
  const shape = inline('shape', [1, 2, 3, 4]);
  const branch = field(6, field(5, inline('in_branch', new Array<number>(5000).fill(9))));
  const ifNode = [...field(4, text('If')), ...field(5, branch)];
  const model = (tensor: number[]) => [
    ...[0x08, 10],
    ...field(7, [...field(1, ifNode), ...field(5, tensor), ...field(5, shape)]),
  ];
  const file = Uint8Array.from(model(inline('weight', weight)));
  const offset = file.findIndex((_, i) => file.subarray(i, i + 100).every((byte) => byte === 7));

  expect([...externalizeWeights(file, 'weights')]).toEqual(model(external('weight', offset, weight.length)));
});
