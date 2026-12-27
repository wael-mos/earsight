import * as ort from 'onnxruntime-web/webgpu';
import { cohere_features } from '../../rust-dsp/pkg/dsp_core.js';
import { withoutStrayMark } from './caption-quality.ts';
import { createPieceDetokenizer, type PieceTokenizer } from './detokenizer.ts';
import { join } from './earlier-phrases.ts';
import { cutLike } from './later-sound.ts';
import type { ModelFiles } from './model-cache.ts';
import { SAMPLE_RATE } from './recent-audio.ts';
import type { TranscribeRequest, Transcriber, Transcription } from './transcriber.ts';
import { prepareGpu, tokenTensor } from './webgpu.ts';

interface Config {
  decoder_start_token_id: number;
  eos_token_id: number;
  prefix: number[];
  modes: { verbatim: number };
  languages: Record<string, number>;
}

type Tensors = Record<string, ort.Tensor>;

const WEIGHTS = 'encoder.onnx.data';
const FEATURE_BINS = 128;
const HEAD_SIZE = 128;
const TOKENS_PER_SECOND = 16;
const EXTRA_TOKENS = 24;
const WARM_UP_SECONDS = [1, 4, 8, 20];
// Of 911 captions in eight languages, 25 fell below this, and 23 of those had at least 30% of their words wrong.
const DOUBT_BELOW = -0.2;

const disposeAll = (tensors: Tensors) => Object.values(tensors).forEach((tensor) => tensor.dispose());

function likeliest(logits: Float32Array): { token: number; logProbability: number } {
  let token = 0;
  for (let id = 1; id < logits.length; id++) if (logits[id]! > logits[token]!) token = id;
  let sum = 0;
  for (const value of logits) sum += Math.exp(value - logits[token]!);
  return { token, logProbability: -Math.log(sum) };
}

/** Cohere Transcribe 2. Far better than Whisper in noise and music, but it only knows `COHERE_LANGUAGES`. */
export class CohereWebGpu implements Transcriber {
  private constructor(
    private readonly encoder: ort.InferenceSession,
    private readonly decoder: ort.InferenceSession,
    private readonly config: Config,
    private readonly detokenize: (tokens: number[]) => string,
  ) {}

  static async load(files: ModelFiles): Promise<CohereWebGpu> {
    await prepareGpu();
    const config = await files.json<Config>('cohere.json');
    const detokenize = createPieceDetokenizer(await files.json<PieceTokenizer>('tokenizer.json'));
    const encoder = await ort.InferenceSession.create(await files.bytes('encoder.onnx'), {
      executionProviders: ['webgpu'],
      externalData: [{ path: WEIGHTS, data: await files.bytes(WEIGHTS) }],
      preferredOutputLocation: 'gpu-buffer',
    });
    const layers = encoder.outputNames.length / 2;
    const locations: Record<string, 'cpu' | 'gpu-buffer'> = { logits: 'cpu' };
    for (let layer = 0; layer < layers; layer++) {
      for (const kind of ['key', 'value']) locations[`present_${kind}.${layer}`] = 'gpu-buffer';
    }
    const decoder = await ort.InferenceSession.create(await files.bytes('decoder.onnx'), {
      executionProviders: ['webgpu'],
      preferredOutputLocation: locations,
    });
    const cohere = new CohereWebGpu(encoder, decoder, config, detokenize);
    await cohere.warmUp();
    return cohere;
  }

  async transcribe({ samples, durationSeconds, language, earlier, keepLike, signal }: TranscribeRequest): Promise<Transcription> {
    const languageToken = this.config.languages[language];
    if (!languageToken) throw new Error(`This model does not know the language "${language}".`);
    const features = cohere_features(earlier ? join([earlier.samples, samples]) : samples);
    const heard = (await this.encoder.run({
      input_features: new ort.Tensor('float32', features, [1, features.length / FEATURE_BINS, FEATURE_BINS]),
    })) as Tensors;
    try {
      const written = [languageToken, ...(earlier?.tokens ?? [])];
      const decoded = await this.decode(heard, written, durationSeconds, signal);
      let { tokens, averageLogProbability } = decoded;
      const kept = keepLike === undefined ? tokens.length : cutLike(tokens, this.detokenize, keepLike);
      if (kept < tokens.length) {
        tokens = tokens.slice(0, kept);
        const sum = decoded.logProbabilities.slice(0, kept).reduce((total, value) => total + value, 0);
        averageLogProbability = sum / Math.max(1, kept);
      }
      return {
        text: withoutStrayMark(this.detokenize(tokens)).trim(),
        segments: undefined,
        tokens,
        givesHint: false,
        language,
        languageProbability: 1,
        averageLogProbability,
        doubtBelow: DOUBT_BELOW,
        noSpeechProbability: undefined,
      };
    } finally {
      disposeAll(heard);
    }
  }

  async release(): Promise<void> {
    await Promise.all([this.encoder.release(), this.decoder.release()]);
  }

  /** Compiles the shaders for short and long phrases, so the first captions are not slow. */
  private async warmUp(): Promise<void> {
    for (const durationSeconds of WARM_UP_SECONDS) {
      const samples = Float32Array.from({ length: durationSeconds * SAMPLE_RATE }, (_, i) => Math.sin(i * i) / 100);
      await this.transcribe({ samples, durationSeconds, language: 'en', previousTokens: [] });
    }
  }

  /** Continues after the tokens that are already written, so it returns only the words of the new phrase. */
  private async decode(heard: Tensors, written: number[], durationSeconds: number, signal?: AbortSignal) {
    const { decoder_start_token_id: start, eos_token_id: end, prefix, modes } = this.config;
    const limit = Math.ceil(durationSeconds * TOKENS_PER_SECOND) + EXTRA_TOKENS;
    const tokens: number[] = [];
    const logProbabilities: number[] = [];
    let logProbability = 0;
    let input = [start, ...prefix, modes.verbatim, ...written];
    let cache = this.emptyCache();
    try {
      while (tokens.length < limit) {
        signal?.throwIfAborted();
        const { logits, ...present } = await this.decoder.run({ input_ids: tokenTensor(input), ...heard, ...cache });
        disposeAll(cache);
        cache = Object.fromEntries(
          Object.entries(present).map(([name, tensor]) => [name.replace('present', 'past'), tensor]),
        );
        const next = likeliest((logits!.data as Float32Array).subarray(-logits!.dims[2]!));
        logProbability += next.logProbability;
        if (next.token === end) break;
        tokens.push(next.token);
        logProbabilities.push(next.logProbability);
        input = [next.token];
      }
    } finally {
      disposeAll(cache);
    }
    return { tokens, logProbabilities, averageLogProbability: logProbability / (tokens.length + 1) };
  }

  private emptyCache(): Tensors {
    const inputs = this.decoder.inputMetadata.filter(({ name }) => name.startsWith('past_'));
    return Object.fromEntries(
      inputs.map((input) => {
        const heads = input.isTensor ? Number(input.shape[1]) : 0;
        return [input.name, new ort.Tensor('float32', new Float32Array(0), [1, heads, 0, HEAD_SIZE])];
      }),
    );
  }
}
