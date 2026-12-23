// Field numbers from onnx.proto.
const MODEL_GRAPH = 7;
const GRAPH_INITIALIZER = 5;
const TENSOR_RAW_DATA = 9;
const TENSOR_EXTERNAL_DATA = 13;
const TENSOR_DATA_LOCATION = 14;
const EXTERNAL = 1;

const VARINT = 0;
const FIXED64 = 1;
const LENGTH_DELIMITED = 2;
const FIXED32 = 5;

/** Smaller tensors are shapes and constants, which the runtime needs inside the graph. */
const MIN_EXTERNAL_BYTES = 1024;

interface Field {
  number: number;
  start: number;
  bodyStart: number;
  end: number;
}

function readVarint(bytes: Uint8Array, at: number): [value: number, next: number] {
  let value = 0;
  let scale = 1;
  for (;;) {
    const byte = bytes[at++]!;
    value += (byte & 0x7f) * scale;
    if (byte < 0x80) return [value, at];
    scale *= 128;
  }
}

function varint(value: number): number[] {
  const bytes: number[] = [];
  while (value >= 128) {
    bytes.push((value % 128) | 0x80);
    value = Math.floor(value / 128);
  }
  return [...bytes, value];
}

function* fieldsOf(bytes: Uint8Array, start: number, end: number): Generator<Field> {
  while (start < end) {
    const [tag, afterTag] = readVarint(bytes, start);
    const wireType = tag % 8;
    let bodyStart = afterTag;
    let next: number;
    if (wireType === VARINT) [, next] = readVarint(bytes, afterTag);
    else if (wireType === FIXED64) next = afterTag + 8;
    else if (wireType === FIXED32) next = afterTag + 4;
    else if (wireType === LENGTH_DELIMITED) {
      const [length, body] = readVarint(bytes, afterTag);
      bodyStart = body;
      next = body + length;
    } else throw new Error('The caption model file is not a valid ONNX model.');
    yield { number: Math.floor(tag / 8), start, bodyStart, end: next };
    start = next;
  }
}

const sizeOf = (parts: Uint8Array[]) => parts.reduce((sum, part) => sum + part.length, 0);

function message(number: number, parts: Uint8Array[]): Uint8Array[] {
  return [Uint8Array.from([...varint(number * 8 + LENGTH_DELIMITED), ...varint(sizeOf(parts))]), ...parts];
}

/** Copies a message, swapping each field for which `replace` returns something. */
function rewrite(
  bytes: Uint8Array,
  { bodyStart, end }: Pick<Field, 'bodyStart' | 'end'>,
  replace: (field: Field) => Uint8Array[] | undefined,
): Uint8Array[] {
  const parts: Uint8Array[] = [];
  let kept = bodyStart;
  for (const field of fieldsOf(bytes, bodyStart, end)) {
    const replacement = replace(field);
    if (!replacement) continue;
    parts.push(bytes.subarray(kept, field.start), ...replacement);
    kept = field.end;
  }
  return [...parts, bytes.subarray(kept, end)];
}

function externalEntry(key: string, value: string): Uint8Array[] {
  const text = (number: number, content: string) => message(number, [new TextEncoder().encode(content)]);
  return message(TENSOR_EXTERNAL_DATA, [...text(1, key), ...text(2, value)]);
}

/**
 * Returns the model's graph with large weights replaced by references into the model file itself.
 * The runtime can then upload weights from the file instead of copying them into WebAssembly memory,
 * which never shrinks. `location` is the name the file is passed under as external data.
 * Weights inside `If` branches stay inline, because ONNX's validator rejects external data there.
 */
export function externalizeWeights(model: Uint8Array, location: string): Uint8Array {
  const tensor = (field: Field): Uint8Array[] | undefined => {
    const raw = fieldsOf(model, field.bodyStart, field.end).find(({ number }) => number === TENSOR_RAW_DATA);
    if (!raw || raw.end - raw.bodyStart < MIN_EXTERNAL_BYTES) return undefined;
    return message(GRAPH_INITIALIZER, [
      ...rewrite(model, field, ({ number }) => (number === TENSOR_RAW_DATA ? [] : undefined)),
      ...externalEntry('location', location),
      ...externalEntry('offset', String(raw.bodyStart)),
      ...externalEntry('length', String(raw.end - raw.bodyStart)),
      Uint8Array.from([...varint(TENSOR_DATA_LOCATION * 8 + VARINT), EXTERNAL]),
    ]);
  };
  const parts = rewrite(model, { bodyStart: 0, end: model.length }, (field) => {
    if (field.number !== MODEL_GRAPH) return undefined;
    const graph = rewrite(model, field, (child) =>
      child.number === GRAPH_INITIALIZER ? tensor(child) : undefined,
    );
    return message(MODEL_GRAPH, graph);
  });
  const result = new Uint8Array(sizeOf(parts));
  let at = 0;
  for (const part of parts) {
    result.set(part, at);
    at += part.length;
  }
  return result;
}
