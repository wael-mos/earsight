import * as ort from 'onnxruntime-web/all';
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

const DECODER_LENGTH = 64;

const result: Record<string, unknown> = {};

async function createSession(
  context: unknown,
  path: string,
  dimensions: Record<string, number>,
  outputs: ort.InferenceSession.SessionOptions['preferredOutputLocation'],
): Promise<ort.InferenceSession> {
  const bytes = await getBytes(path);
  const create = (strict: boolean) =>
    ort.InferenceSession.create(bytes, {
      executionProviders: [
        { name: 'webnn', context, deviceType: 'gpu' } as ort.InferenceSession.ExecutionProviderConfig,
      ],
      freeDimensionOverrides: { batch_size: 1, ...dimensions },
      graphOptimizationLevel: 'all',
      preferredOutputLocation: outputs,
      extra: { session: { disable_cpu_ep_fallback: strict ? '1' : '0' } },
    });

  const record: Record<string, unknown> = {};
  result[path] = record;
  let start = performance.now();
  try {
    const session = await create(true);
    record.strict = true;
    record.createMs = performance.now() - start;
    return session;
  } catch (error) {
    record.strict = false;
    record.strictError = String(error);
  }
  start = performance.now();
  const session = await create(false);
  record.createMs = performance.now() - start;
  return session;
}

async function benchEncoder(context: unknown, model: string, config: ModelConfig, mel: Float32Array) {
  const session = await createSession(
    context,
    `models/${model}/onnx/encoder_model_fp16.onnx`,
    { feature_size: config.num_mel_bins, encoder_sequence_length: 3000 },
    'ml-tensor',
  );
  const feeds = { input_features: new ort.Tensor('float32', mel, [1, config.num_mel_bins, 3000]) };
  const times: number[] = [];
  for (let i = 0; i <= WARM_RUNS; i++) {
    const start = performance.now();
    const output = (await session.run(feeds))['last_hidden_state']!;
    await output.getData();
    times.push(performance.now() - start);
    output.dispose();
  }
  result.encoderFirstMs = times[0];
  result.encoderMs = stats(times.slice(1));
  const hidden = (await session.run(feeds))['last_hidden_state']!;
  return { hidden, release: () => session.release() };
}

async function benchFixedWindowDecoder(
  context: unknown,
  job: Job,
  generation: GenerationConfig,
  hidden: ort.Tensor,
): Promise<void> {
  const session = await createSession(
    context,
    `models/${job.model}/onnx/decoder_model_fp16.onnx`,
    {
      decoder_sequence_length: DECODER_LENGTH,
      'encoder_sequence_length / 2': 1500,
      encoder_sequence_length_out: 1500,
      'past_decoder_sequence_length + 1': DECODER_LENGTH,
    },
    'cpu',
  );
  const language = generation.lang_to_id[`<|${job.language}|>`];
  if (language === undefined) throw new Error(`model has no language ${job.language}`);
  const prompt = [
    generation.decoder_start_token_id,
    language,
    generation.task_to_id.transcribe,
    generation.no_timestamps_token_id,
  ];
  const tokens = [...prompt];
  const times: number[] = [];
  while (tokens.length < DECODER_LENGTH) {
    const ids = new BigInt64Array(DECODER_LENGTH).fill(BigInt(generation.eos_token_id));
    tokens.forEach((token, i) => (ids[i] = BigInt(token)));
    const start = performance.now();
    const outputs = await session.run(
      { input_ids: new ort.Tensor('int64', ids, [1, DECODER_LENGTH]), encoder_hidden_states: hidden },
      ['logits'],
    );
    const logits = outputs['logits']!;
    const vocabSize = logits.dims[2]!;
    const row = (logits.data as Float32Array).subarray(
      (tokens.length - 1) * vocabSize,
      tokens.length * vocabSize,
    );
    let best = -1;
    for (let id = 0; id <= generation.eos_token_id; id++) {
      if (tokens.length === prompt.length && generation.begin_suppress_tokens.includes(id)) continue;
      if (best < 0 || row[id]! > row[best]!) best = id;
    }
    times.push(performance.now() - start);
    logits.dispose();
    if (best === generation.eos_token_id) break;
    tokens.push(best);
  }
  const generated = tokens.slice(prompt.length);
  const vocab = await getJson<Record<string, number>>(`models/${job.model}/vocab.json`);
  result.transcript = detokenize(generated, vocab);
  result.fixedWindow = {
    length: DECODER_LENGTH,
    generatedTokens: generated.length,
    firstStepMs: times[0],
    stepMs: times.length > 1 ? stats(times.slice(1)) : null,
    totalMs: times.reduce((sum, ms) => sum + ms, 0),
  };
  await session.release();
}

/**
 * Times one cached decoder step with zero-filled key/values of a fixed length.
 * The stock export derives positions from the cache length, so this measures speed only, not text.
 */
async function benchCachedStep(context: MLContextLike, model: string, config: ModelConfig): Promise<void> {
  const past = DECODER_LENGTH - 1;
  const layers = Array.from({ length: config.decoder_layers }, (_, i) => i);
  const locations: Record<string, 'cpu' | 'ml-tensor'> = { logits: 'cpu' };
  for (const layer of layers) {
    for (const kind of ['key', 'value']) locations[`present.${layer}.decoder.${kind}`] = 'ml-tensor';
  }
  const session = await createSession(
    context,
    `models/${model}/onnx/decoder_with_past_model_fp16.onnx`,
    {
      past_decoder_sequence_length: past,
      'past_decoder_sequence_length + 1': past + 1,
      encoder_sequence_length_out: 1500,
    },
    locations,
  );
  const heads = config.decoder_attention_heads;
  const feeds: Record<string, ort.Tensor> = { input_ids: new ort.Tensor('int64', [50257n], [1, 1]) };
  const owned: { destroy(): void }[] = [];
  for (const layer of layers) {
    for (const [side, length] of [['decoder', past], ['encoder', 1500]] as const) {
      for (const kind of ['key', 'value']) {
        const dims = [1, heads, length, config.d_model / heads];
        const tensor = await context.createTensor({ dataType: 'float32', shape: dims, writable: true });
        context.writeTensor(tensor, new Float32Array(dims.reduce((a, b) => a * b)));
        owned.push(tensor);
        feeds[`past_key_values.${layer}.${side}.${kind}`] = ort.Tensor.fromMLTensor(tensor as never, {
          dataType: 'float32',
          dims,
        });
      }
    }
  }
  const times: number[] = [];
  for (let i = 0; i <= WARM_RUNS * 3; i++) {
    const start = performance.now();
    const outputs = await session.run(feeds);
    times.push(performance.now() - start);
    for (const output of Object.values(outputs)) output.dispose();
  }
  result.cachedStep = { pastLength: past, firstMs: times[0], stepMs: stats(times.slice(1)) };
  owned.forEach((tensor) => tensor.destroy());
  await session.release();
}

interface MLContextLike {
  createTensor(descriptor: object): Promise<{ destroy(): void }>;
  writeTensor(tensor: unknown, data: Float32Array): void;
}

async function main(): Promise<void> {
  const job = await getJson<Job>('job');
  const ml = (navigator as unknown as { ml?: { createContext(options: object): Promise<MLContextLike> } }).ml;
  result.hasNavigatorMl = ml !== undefined;
  result.visibility = document.visibilityState;
  if (!ml) throw new Error('navigator.ml is missing in the offscreen document');

  ort.env.wasm.wasmPaths = chrome.runtime.getURL('ort/');
  ort.env.wasm.numThreads = 1;
  const context = await ml.createContext({ deviceType: 'gpu', powerPreference: 'high-performance' });
  const config = await getJson<ModelConfig>(`models/${job.model}/config.json`);
  const generation = await getJson<GenerationConfig>(`models/${job.model}/generation_config.json`);
  const pcm = readWav(await getBytes('clip.wav'));
  result.clipSeconds = pcm.length / 16000;

  const encoder = await benchEncoder(context, job.model, config, logMel(pcm, config.num_mel_bins));
  await post('progress', result);
  await benchFixedWindowDecoder(context, job, generation, encoder.hidden);
  encoder.hidden.dispose();
  await encoder.release();
  await post('progress', result);
  await benchCachedStep(context, job.model, config);
}

main()
  .catch((error: unknown) => {
    result.error = error instanceof Error ? (error.stack ?? error.message) : String(error);
  })
  .finally(() => post('result', result));
