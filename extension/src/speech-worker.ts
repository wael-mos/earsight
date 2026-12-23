import * as ort from 'onnxruntime-web/wasm';
import initDsp, { AudioPipeline, type SpeechChunk } from '../../rust-dsp/pkg/dsp_core.js';
import { describeError, epochNow, type SpeechSegment, type SpeechWorkerCommand, type SpeechWorkerEvent } from './messages.ts';

const asset = (path: string) => new URL(path, self.location.href).href;
const emit = (event: SpeechWorkerEvent, transfer: Transferable[] = []) =>
  (self as unknown as Worker).postMessage(event, transfer);

const SAMPLE_RATE = new ort.Tensor('int64', [16_000n], []);
const PREVIEW_INTERVAL_FRAMES = 12;
const VOICE_BINS = 80;
const VOICE_MEMORY = [8, 128, 19];

class SpeechDetector {
  private state = new ort.Tensor('float32', new Float32Array(256), [2, 1, 128]);

  constructor(private readonly model: ort.InferenceSession) {}

  async score(frame: Float32Array): Promise<number> {
    const { output, stateN } = await this.model.run({
      input: new ort.Tensor('float32', frame, [1, frame.length]),
      state: this.state,
      sr: SAMPLE_RATE,
    });
    this.state = stateN as ort.TypedTensor<'float32'>;
    return (output!.data as Float32Array)[0]!;
  }
}

/** FireRedVAD, which also hears singing under music. Silero decides about speech, see `missed_voice.rs`. */
class SungVoiceDetector {
  private memory = new ort.Tensor('float32', new Float32Array(VOICE_MEMORY.reduce((a, b) => a * b)), VOICE_MEMORY);

  constructor(private readonly model: ort.InferenceSession) {}

  async score(features: Float32Array): Promise<number> {
    const frames = features.length / VOICE_BINS;
    const { voice, next_memory } = await this.model.run({
      features: new ort.Tensor('float32', features, [1, frames, VOICE_BINS]),
      memory: this.memory,
    });
    this.memory = next_memory as ort.TypedTensor<'float32'>;
    return (voice!.data as Float32Array).reduce((sum, probability) => sum + probability, 0) / frames;
  }
}

class Listener {
  private readonly pipeline: AudioPipeline;
  private readonly detector: SpeechDetector;
  private readonly sungDetector: SungVoiceDetector;
  private draining: Promise<void> = Promise.resolve();
  private skippedSeconds = 0;
  private framesSincePreview = 0;
  private abandoned = false;

  constructor(
    [speechModel, sungModel]: [ort.InferenceSession, ort.InferenceSession],
    private readonly audio: MessagePort | undefined,
    private readonly sampleRate: number,
  ) {
    this.pipeline = new AudioPipeline(sampleRate);
    this.detector = new SpeechDetector(speechModel);
    this.sungDetector = new SungVoiceDetector(sungModel);
    if (!audio) return;
    audio.onmessage = ({ data: [left, right] }: MessageEvent<[Float32Array, Float32Array]>) => {
      this.pipeline.process_audio(left, right);
      this.draining = this.draining.then(() => this.drain()).catch(fail);
    };
  }

  /** Takes one second at a time, because the pipeline holds only a few. */
  async hear(left: Float32Array, right: Float32Array): Promise<void> {
    for (let start = 0; start < left.length && !this.abandoned; start += this.sampleRate) {
      const end = start + this.sampleRate;
      this.pipeline.process_audio(left.subarray(start, end), right.subarray(start, end));
      await this.drain();
    }
  }

  abandon(): void {
    this.abandoned = true;
  }

  free(): void {
    this.pipeline.free();
  }

  async stop(): Promise<void> {
    this.audio?.close();
    await this.draining;
    this.emitChunk('speech', this.pipeline.flush());
    this.pipeline.free();
  }

  private async drain(): Promise<void> {
    for (let frame = this.pipeline.pop_vad_frame(); frame; frame = this.pipeline.pop_vad_frame()) {
      const speech = await this.detector.score(frame);
      const voice = await this.sungDetector.score(this.pipeline.voice_frames());
      this.emitChunk('speech', this.pipeline.update_vad(speech, voice));
      this.framesSincePreview++;
    }
    if (this.audio && this.framesSincePreview >= PREVIEW_INTERVAL_FRAMES) {
      this.framesSincePreview = 0;
      this.emitChunk('preview', this.pipeline.phrase_in_progress());
    }
    const skipped = this.pipeline.dropped_seconds - this.skippedSeconds;
    if (skipped > 0) {
      this.skippedSeconds += skipped;
      emit({ type: 'skipped', seconds: skipped });
    }
  }

  private emitChunk(type: 'speech' | 'preview', chunk: SpeechChunk | undefined): void {
    if (!chunk) return;
    const detectedAt = epochNow();
    const withMusic = chunk.with_music();
    const segment: SpeechSegment = {
      samples: chunk.samples(),
      startSeconds: chunk.start_seconds,
      durationSeconds: chunk.duration_seconds,
      capped: chunk.capped,
      detectedAt,
      ...(chunk.weak && { weak: true }),
      ...(withMusic && { withMusic }),
    };
    chunk.free();
    emit({ type, segment }, [segment.samples.buffer, ...(withMusic ? [withMusic.buffer] : [])]);
  }
}

function fail(error: unknown): void {
  emit({ type: 'error', message: `Speech detection failed: ${describeError(error)}` });
}

ort.env.wasm.wasmPaths = asset('ort/');
ort.env.wasm.numThreads = 1;

const load = (path: string) => ort.InferenceSession.create(asset(path), { executionProviders: ['wasm'] });
const models = Promise.all([
  load('silero_vad.onnx'),
  load('missed-voice.onnx'),
  initDsp({ module_or_path: asset('dsp_core_bg.wasm') }),
]).then(([speech, sung]): [ort.InferenceSession, ort.InferenceSession] => [speech, sung]);
models.catch(fail);

let listener: Listener | undefined;

async function handle(command: SpeechWorkerCommand): Promise<void> {
  if (command.type === 'start') {
    listener = new Listener(await models, command.audio, command.sampleRate);
    return;
  }
  if (command.type === 'hear') return listener?.hear(command.left, command.right);
  if (command.type === 'abandon') {
    listener?.free();
    listener = undefined;
    emit({ type: 'abandoned' });
    return;
  }
  await listener?.stop();
  listener = undefined;
  emit({ type: 'stopped' });
}

let commands: Promise<void> = Promise.resolve();
self.onmessage = ({ data }: MessageEvent<SpeechWorkerCommand>) => {
  // The sound before it is still in line, and must not be listened to first.
  if (data.type === 'abandon') listener?.abandon();
  commands = commands.then(() => handle(data)).catch(fail);
};
