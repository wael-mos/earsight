import * as ort from 'onnxruntime-web/webgpu';
import { logMel } from './mel';
import {
  detokenize,
  getBytes,
  getJson,
  post,
  readWav,
  stats,
  WARM_RUNS,
  type GenerationConfig,
  type Job,
  type ModelConfig,
} from './shared';

declare const chrome: { runtime: { getURL(path: string): string } };

const MAX_TOKENS = 64;
const result: Record<string, unknown> = {};

async function createSession(
  path: string,
  preferredOutputLocation: ort.InferenceSession.SessionOptions['preferredOutputLocation'],
): Promise<ort.InferenceSession> {
  const bytes = await getBytes(path);
  const start = performance.now();
  const session = await ort.InferenceSession.create(bytes, {
    executionProviders: ['webgpu'],
    graphOptimizationLevel: 'all',
    preferredOutputLocation,
  });
  result[path] = { createMs: performance.now() - start };
  return session;
}

function cacheLocations(layers: number, sides: string[]): Record<string, 'cpu' | 'gpu-buffer'> {
  const locations: Record<string, 'cpu' | 'gpu-buffer'> = { logits: 'cpu' };
  for (let layer = 0; layer < layers; layer++) {
    for (const side of sides) {
      for (const kind of ['key', 'value']) locations[`present.${layer}.${side}.${kind}`] = 'gpu-buffer';
    }
  }
  return locations;
}

async function main(): Promise<void> {
  const job = await getJson<Job>('job');
  const adapter = await (
    navigator as unknown as {
      gpu: { requestAdapter(options: object): Promise<{ info: { vendor: string; architecture: string } } | null> };
    }
  ).gpu.requestAdapter({ powerPreference: 'high-performance' });
  result.adapter = `${adapter?.info.vendor} ${adapter?.info.architecture}`;
  result.hasNavigatorMl = 'ml' in navigator;

  ort.env.wasm.wasmPaths = chrome.runtime.getURL('ort/');
  ort.env.wasm.numThreads = 1;
  ort.env.webgpu.powerPreference = 'high-performance';

  const folder = `models/${job.model}`;
  const config = await getJson<ModelConfig>(`${folder}/config.json`);
  const generation = await getJson<GenerationConfig>(`${folder}/generation_config.json`);
  const vocab = await getJson<Record<string, number>>(`${folder}/vocab.json`);
  const pcm = readWav(await getBytes('clip.wav'));
  const mel = logMel(pcm, config.num_mel_bins);
  result.clipSeconds = pcm.length / 16000;

  const encoder = await createSession(`${folder}/onnx/encoder_model_fp16.onnx`, 'gpu-buffer');
  const prefill = await createSession(
    `${folder}/onnx/decoder_model_fp16.onnx`,
    cacheLocations(config.decoder_layers, ['decoder', 'encoder']),
  );
  const step = await createSession(
    `${folder}/onnx/decoder_with_past_model_fp16.onnx`,
    cacheLocations(config.decoder_layers, ['decoder']),
  );

  const language = generation.lang_to_id[`<|${job.language}|>`];
  if (language === undefined) throw new Error(`model has no language ${job.language}`);
  const prompt = [
    generation.decoder_start_token_id,
    language,
    generation.task_to_id.transcribe,
    generation.no_timestamps_token_id,
  ];

  const pickToken = (logits: ort.Tensor, first: boolean): number => {
    const vocabSize = logits.dims[2]!;
    const row = (logits.data as Float32Array).subarray(-vocabSize);
    let best = -1;
    for (let id = 0; id <= generation.eos_token_id; id++) {
      if (first && generation.begin_suppress_tokens.includes(id)) continue;
      if (best < 0 || row[id]! > row[best]!) best = id;
    }
    return best;
  };

  const transcribe = async () => {
    const start = performance.now();
    const features = new ort.Tensor('float32', mel, [1, config.num_mel_bins, 3000]);
    const hidden = (await encoder.run({ input_features: features }))['last_hidden_state']!;
    const ids = new ort.Tensor('int64', BigInt64Array.from(prompt, BigInt), [1, prompt.length]);
    let outputs = await prefill.run({ input_ids: ids, encoder_hidden_states: hidden });
    hidden.dispose();
    const firstTokenMs = performance.now() - start;

    const cache: Record<string, ort.Tensor> = {};
    const keepCache = () => {
      for (const [name, tensor] of Object.entries(outputs)) {
        if (name === 'logits') continue;
        const input = name.replace('present', 'past_key_values');
        cache[input]?.dispose();
        cache[input] = tensor;
      }
    };
    keepCache();
    const tokens: number[] = [];
    const steps: number[] = [];
    let token = pickToken(outputs['logits']!, true);
    while (token !== generation.eos_token_id && tokens.length < MAX_TOKENS) {
      tokens.push(token);
      const stepStart = performance.now();
      outputs = await step.run({ input_ids: new ort.Tensor('int64', [BigInt(token)], [1, 1]), ...cache });
      token = pickToken(outputs['logits']!, false);
      steps.push(performance.now() - stepStart);
      keepCache();
    }
    const totalMs = performance.now() - start;
    for (const tensor of Object.values(cache)) tensor.dispose();
    return { tokens, steps, firstTokenMs, totalMs };
  };

  const cold = await transcribe();
  result.transcript = detokenize(cold.tokens, vocab);
  result.generatedTokens = cold.tokens.length;
  result.coldTotalMs = cold.totalMs;
  const warm = [];
  for (let i = 0; i < WARM_RUNS; i++) warm.push(await transcribe());
  result.firstTokenMs = stats(warm.map((run) => run.firstTokenMs));
  result.stepMs = stats(warm.flatMap((run) => run.steps));
  result.totalMs = stats(warm.map((run) => run.totalMs));
}

main()
  .catch((error: unknown) => {
    result.error = error instanceof Error ? (error.stack ?? error.message) : String(error);
  })
  .finally(() => post('result', result));
