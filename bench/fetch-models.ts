// Downloads the caption and separation models into bench/models/. Whisper comes as FP16 for the benchmark and tests, and 4-bit for `bun run accuracy`.
// Files are verified against the SHA-256 Hugging Face publishes and renamed only once complete.
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';

interface TreeEntry {
  path: string;
  size: number;
  lfs?: { oid: string };
}

const CONFIGS = ['config.json', 'generation_config.json', 'preprocessor_config.json', 'vocab.json'];
const GRAPHS = ['encoder_model', 'decoder_model', 'decoder_with_past_model'];
const whisperFiles = (formats: string[]) => [
  ...CONFIGS,
  ...formats.flatMap((format) => GRAPHS.map((graph) => `onnx/${graph}_${format}.onnx`)),
];

// Small has no complete q4f16 export.
const MODELS = {
  cohere: {
    repo: 'danyalmalik/Cohere-Transcribe-2-ONNX-WebGPU',
    files: ['cohere.json', 'tokenizer.json', 'encoder.onnx', 'encoder.onnx.data', 'decoder.onnx'],
  },
  separator: {
    repo: 'musetric/mel-band-roformer-duality-kara2-student-onnx',
    files: ['duality_kara2_student_core_t1100.onnx', 'duality_kara2_student_core_t1100.onnx.data'],
  },
  small: { repo: 'onnx-community/whisper-small', files: whisperFiles(['fp16', 'q4']) },
  turbo: { repo: 'onnx-community/whisper-large-v3-turbo', files: whisperFiles(['fp16', 'q4f16']) },
};

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return (await response.json()) as T;
}

async function download(url: string, target: string, entry: TreeEntry): Promise<void> {
  const existing = await stat(target).catch(() => null);
  if (existing?.size === entry.size) {
    console.log(`have ${target}`);
    return;
  }
  const response = await fetch(url);
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status} for ${url}`);

  const partial = `${target}.partial`;
  await mkdir(dirname(target), { recursive: true });
  const hasher = new Bun.CryptoHasher('sha256');
  const writer = Bun.file(partial).writer();
  let size = 0;
  for await (const chunk of response.body) {
    hasher.update(chunk);
    size += chunk.byteLength;
    writer.write(chunk);
    await writer.flush();
  }
  await writer.end();

  const digest = hasher.digest('hex');
  if (size !== entry.size || (entry.lfs && digest !== entry.lfs.oid)) {
    await rm(partial);
    throw new Error(`verification failed for ${url}: ${size} bytes, sha256 ${digest}`);
  }
  await rename(partial, target);
  console.log(`saved ${target} (${(size / 1e6).toFixed(0)} MB)`);
}

for (const [name, { repo, files }] of Object.entries(MODELS)) {
  const { sha } = await getJson<{ sha: string }>(`https://huggingface.co/api/models/${repo}`);
  const tree = await getJson<TreeEntry[]>(
    `https://huggingface.co/api/models/${repo}/tree/${sha}?recursive=true`,
  );
  console.log(`${repo} @ ${sha}`);
  for (const file of files) {
    const entry = tree.find((candidate) => candidate.path === file);
    if (!entry) throw new Error(`${repo} has no ${file}`);
    await download(
      `https://huggingface.co/${repo}/resolve/${sha}/${file}`,
      join(import.meta.dir, 'models', name, file),
      entry,
    );
  }
}
console.log('MODELS READY');
