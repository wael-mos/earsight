import * as ort from 'onnxruntime-web/webgpu';
import { whisper_features } from '../../rust-dsp/pkg/dsp_core.js';
import { THRESHOLDS } from './caption-quality.ts';
import type { ModelFiles } from './model-cache.ts';
import { externalizeWeights } from './onnx-weights.ts';
import { SAMPLE_RATE } from './recent-audio.ts';
import type { LanguageProbabilities } from './language-lock.ts';
import type { LanguageDetector, TimedText, TranscribeRequest, Transcriber, Transcription } from './transcriber.ts';
import { createDetokenizer } from './detokenizer.ts';
import { TokenPicker, type SpecialTokens } from './token-picker.ts';
import { prepareGpu, tokenTensor } from './webgpu.ts';

interface ModelConfig {
  num_mel_bins: number;
  decoder_layers: number;
  vocab_size: number;
}

interface GenerationConfig extends SpecialTokens {
  decoder_start_token_id: number;
  lang_to_id: Record<string, number>;
  task_to_id: { transcribe: number };
}

type Cache = Record<string, ort.Tensor>;

const WEIGHTS = 'weights';
const MEL_FRAMES = 3000;
const MAX_CONTEXT_TOKENS = 64;
const TOKENS_PER_SECOND = 12;
const EXTRA_TOKENS = 16;
const TIMESTAMPS_PER_SECOND = 50;
const END_TOLERANCE_SECONDS = 0.2;

async function createSession(
  files: ModelFiles,
  path: string,
  preferredOutputLocation: ort.InferenceSession.SessionOptions['preferredOutputLocation'],
): Promise<ort.InferenceSession> {
  const data = await files.bytes(path);
  return ort.InferenceSession.create(externalizeWeights(data, WEIGHTS), {
    executionProviders: ['webgpu'],
    externalData: [{ path: WEIGHTS, data }],
    graphOptimizationLevel: 'all',
    preferredOutputLocation,
  });
}

function cacheOnGpu(layers: number, sides: string[]): Record<string, 'cpu' | 'gpu-buffer'> {
  const locations: Record<string, 'cpu' | 'gpu-buffer'> = { logits: 'cpu' };
  for (let layer = 0; layer < layers; layer++) {
    for (const side of sides) {
      for (const kind of ['key', 'value']) locations[`present.${layer}.${side}.${kind}`] = 'gpu-buffer';
    }
  }
  return locations;
}

function logSumExp(logits: Float32Array): number {
  const peak = logits.reduce((a, b) => Math.max(a, b), -Infinity);
  return peak + Math.log(logits.reduce((sum, value) => sum + Math.exp(value - peak), 0));
}

export class WhisperWebGpu implements Transcriber, LanguageDetector {
  private readonly languages: Map<number, string>;
  private readonly detokenize: (tokens: number[]) => string;
  /**
   * Whisper is asked for timestamps although only speaker changes use them. Without them it often stops early
   * or answers "Thank you." in the middle of clear speech.
   */
  private readonly picker: TokenPicker;

  private constructor(
    private readonly encoder: ort.InferenceSession,
    private readonly prefill: ort.InferenceSession,
    private readonly step: ort.InferenceSession,
    private readonly config: ModelConfig,
    private readonly generation: GenerationConfig,
    vocab: Record<string, number>,
  ) {
    this.languages = new Map(Object.entries(generation.lang_to_id).map(([token, id]) => [id, token.slice(2, -2)]));
    this.detokenize = createDetokenizer(vocab);
    this.picker = new TokenPicker(generation);
  }

  static async load(files: ModelFiles): Promise<WhisperWebGpu> {
    await prepareGpu();
    const config = await files.json<ModelConfig>('config.json');
    const generation = await files.json<GenerationConfig>('generation_config.json');
    const vocab = await files.json<Record<string, number>>('vocab.json');
    const encoder = await createSession(files, 'onnx/encoder_model_fp16.onnx', 'gpu-buffer');
    const layers = config.decoder_layers;
    // One merged decoder file exists and would save about 130 MB of RAM, but it was 23% slower.
    const prefill = await createSession(
      files,
      'onnx/decoder_model_fp16.onnx',
      cacheOnGpu(layers, ['decoder', 'encoder']),
    );
    const step = await createSession(
      files,
      'onnx/decoder_with_past_model_fp16.onnx',
      cacheOnGpu(layers, ['decoder']),
    );
    const whisper = new WhisperWebGpu(encoder, prefill, step, config, generation, vocab);
    await whisper.warmUp();
    return whisper;
  }

  async transcribe(request: TranscribeRequest): Promise<Transcription> {
    const hidden = await this.encode(request.samples);
    try {
      request.signal?.throwIfAborted();
      const { timedTokens, ...decoded } = await this.decode(hidden, request.language, request);
      return {
        ...decoded,
        text: this.detokenize(decoded.tokens).trim(),
        segments: this.segment(timedTokens),
        givesHint: true,
        doubtBelow: THRESHOLDS.uncertainLogProbability,
        language: request.language,
        languageProbability: 1,
      };
    } finally {
      hidden.dispose();
    }
  }

  async detectLanguage(samples: Float32Array): Promise<LanguageProbabilities> {
    const hidden = await this.encode(samples);
    try {
      return await this.languageOf(hidden);
    } finally {
      hidden.dispose();
    }
  }

  async release(): Promise<void> {
    await Promise.all([this.encoder.release(), this.prefill.release(), this.step.release()]);
  }

  /** Compiles every shader so the first real caption is not slow. */
  private async warmUp(): Promise<void> {
    const samples = new Float32Array(SAMPLE_RATE);
    await this.detectLanguage(samples);
    await this.transcribe({ samples, durationSeconds: 1, language: 'en', previousTokens: [] });
  }

  private async encode(samples: Float32Array): Promise<ort.Tensor> {
    const melBins = this.config.num_mel_bins;
    const features = new ort.Tensor('float32', whisper_features(samples, melBins), [1, melBins, MEL_FRAMES]);
    return (await this.encoder.run({ input_features: features })).last_hidden_state!;
  }

  private async languageOf(hidden: ort.Tensor): Promise<LanguageProbabilities> {
    const { logits, ...cache } = await this.prefill.run({
      input_ids: tokenTensor([this.generation.decoder_start_token_id]),
      encoder_hidden_states: hidden,
    });
    for (const tensor of Object.values(cache)) tensor.dispose();
    const ids = [...this.languages.keys()];
    const scores = Float32Array.from(ids, (id) => (logits!.data as Float32Array)[id]!);
    const total = logSumExp(scores);
    return new Map(ids.map((id, i) => [this.languages.get(id)!, Math.exp(scores[i]! - total)]));
  }

  /** Splits the text at Whisper's timestamps. */
  private segment(timedTokens: number[]): TimedText[] {
    const pieces: { tokens: number[]; startSeconds: number }[] = [{ tokens: [], startSeconds: 0 }];
    for (const token of timedTokens) {
      if (token < this.picker.firstTimestamp) pieces.at(-1)!.tokens.push(token);
      else pieces.push({ tokens: [], startSeconds: (token - this.picker.firstTimestamp) / TIMESTAMPS_PER_SECOND });
    }
    return pieces
      .filter(({ tokens }) => tokens.length > 0)
      .map(({ tokens, startSeconds }) => ({ text: this.detokenize(tokens), startSeconds }));
  }

  private async decode(hidden: ort.Tensor, language: string, request: TranscribeRequest) {
    const { generation, picker } = this;
    const languageToken = generation.lang_to_id[`<|${language}|>`];
    if (languageToken === undefined) throw new Error(`This model does not know the language "${language}".`);

    // Whisper's vocabulary ends with startofprev, nospeech, notimestamps, in that order.
    const noSpeechToken = generation.no_timestamps_token_id - 1;
    const previousToken = generation.no_timestamps_token_id - 2;
    const context = request.previousTokens.slice(-MAX_CONTEXT_TOKENS);
    const prompt = [
      ...(context.length > 0 ? [previousToken, ...context] : []),
      generation.decoder_start_token_id,
      languageToken,
      generation.task_to_id.transcribe,
      picker.firstTimestamp,
    ];

    const { logits, ...firstCache } = await this.prefill.run({
      input_ids: tokenTensor(prompt),
      encoder_hidden_states: hidden,
    });
    const cache: Cache = {};
    this.updateCache(cache, firstCache);
    try {
      const vocabSize = logits!.dims[2]!;
      const rows = logits!.data as Float32Array;
      const startRow = rows.subarray((prompt.length - 4) * vocabSize, (prompt.length - 3) * vocabSize);
      const noSpeechProbability = Math.exp(startRow[noSpeechToken]! - logSumExp(startRow));

      const limit = Math.ceil(request.durationSeconds * TOKENS_PER_SECOND) + EXTRA_TOKENS;
      const tokens: number[] = [];
      let next = picker.pick(rows.subarray(-vocabSize), tokens);
      let logProbability = next.logProbability;
      while (next.token !== generation.eos_token_id && tokens.length < limit) {
        request.signal?.throwIfAborted();
        tokens.push(next.token);
        if (next.token >= picker.firstTimestamp + (request.durationSeconds - END_TOLERANCE_SECONDS) * TIMESTAMPS_PER_SECOND) break;
        const { logits: stepLogits, ...stepCache } = await this.step.run({
          input_ids: tokenTensor([next.token]),
          ...cache,
        });
        this.updateCache(cache, stepCache);
        next = picker.pick(stepLogits!.data as Float32Array, tokens);
        logProbability += next.logProbability;
      }
      return {
        timedTokens: tokens,
        tokens: tokens.filter((token) => token < generation.eos_token_id),
        noSpeechProbability,
        averageLogProbability: logProbability / (tokens.length + 1),
      };
    } finally {
      for (const tensor of Object.values(cache)) tensor.dispose();
    }
  }

  private updateCache(cache: Cache, present: Cache): void {
    for (const [name, tensor] of Object.entries(present)) {
      const input = name.replace('present', 'past_key_values');
      cache[input]?.dispose();
      cache[input] = tensor;
    }
  }

}
