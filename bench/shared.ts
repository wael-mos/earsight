export const WARM_RUNS = 10;
const SERVER = 'http://127.0.0.1:47615';

export interface Job {
  model: string;
  language: string;
}

export interface ModelConfig {
  num_mel_bins: number;
  d_model: number;
  decoder_layers: number;
  decoder_attention_heads: number;
}

export interface GenerationConfig {
  decoder_start_token_id: number;
  eos_token_id: number;
  no_timestamps_token_id: number;
  begin_suppress_tokens: number[];
  lang_to_id: Record<string, number>;
  task_to_id: { transcribe: number };
}

export async function post(path: string, body: unknown): Promise<void> {
  await fetch(`${SERVER}/${path}`, { method: 'POST', body: JSON.stringify(body) });
}

export async function getJson<T>(path: string): Promise<T> {
  const response = await fetch(`${SERVER}/${path}`);
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${path}`);
  return (await response.json()) as T;
}

export async function getBytes(path: string): Promise<Uint8Array> {
  const response = await fetch(`${SERVER}/${path}`);
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${path}`);
  return new Uint8Array(await response.arrayBuffer());
}

export function stats(samples: number[]): { median: number; min: number; max: number } {
  const sorted = samples.toSorted((a, b) => a - b);
  return { median: sorted[sorted.length >> 1]!, min: sorted[0]!, max: sorted.at(-1)! };
}

export function readWav(bytes: Uint8Array): Float32Array {
  const view = new DataView(bytes.buffer);
  let offset = 12;
  while (view.getUint32(offset, false) !== 0x64617461) offset += 8 + view.getUint32(offset + 4, true);
  const samples = new Int16Array(bytes.slice(offset + 8, offset + 8 + view.getUint32(offset + 4, true)).buffer);
  return Float32Array.from(samples, (sample) => sample / 32768);
}

export function detokenize(ids: number[], vocab: Record<string, number>): string {
  const printable = [...Array(256).keys()].filter(
    (b) => (b >= 33 && b <= 126) || (b >= 161 && b <= 172) || b >= 174,
  );
  const byteOf = new Map(printable.map((b) => [String.fromCodePoint(b), b]));
  let next = 256;
  for (let b = 0; b < 256; b++) if (!printable.includes(b)) byteOf.set(String.fromCodePoint(next++), b);
  const tokenOf = new Map(Object.entries(vocab).map(([token, id]) => [id, token]));
  const bytes = ids.flatMap((id) => [...(tokenOf.get(id) ?? '')].map((char) => byteOf.get(char) ?? 63));
  return new TextDecoder().decode(Uint8Array.from(bytes));
}
