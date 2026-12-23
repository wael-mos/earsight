import * as ort from 'onnxruntime-web/webgpu';
import { MixedSound, separation_samples } from '../../rust-dsp/pkg/dsp_core.js';
import type { SeparationCommand, SeparationReply } from './messages.ts';
import { fetchModel } from './model-cache.ts';
import { prepareGpu } from './webgpu.ts';

const GRAPH = 'duality_kara2_student_core_t1100.onnx';
const WEIGHTS = `${GRAPH}.data`;
const INPUT_SHAPE = [1, 2050, 1100, 2];
const RETRY_AFTER_MS = 60_000;

let session: ort.InferenceSession | undefined;
let loading: Promise<void> | undefined;
let retryAt = 0;

async function separate(withMusic: Float32Array, length: number): Promise<Float32Array> {
  const sound = new MixedSound(withMusic);
  try {
    const { masks } = await session!.run({ stft_repr: new ort.Tensor('float32', sound.model_input(), INPUT_SHAPE) });
    // The second half of the masks would split the voice further, into lead and backing vocals.
    const all = masks!.data as Float32Array;
    return sound.voice(all.subarray(0, all.length / 2), length);
  } finally {
    sound.free();
  }
}

async function load(): Promise<void> {
  const files = await fetchModel('separator', () => undefined, new AbortController().signal);
  await prepareGpu();
  session = await ort.InferenceSession.create(await files.bytes(GRAPH), {
    executionProviders: ['webgpu'],
    externalData: [{ path: WEIGHTS, data: await files.bytes(WEIGHTS) }],
  });
  // Compiles the shaders, so the first phrase is not slow.
  await separate(new Float32Array(separation_samples()), 1);
}

/** Captions carry on with the music while this runs, and also when it fails. */
function ensureLoaded(): Promise<void> {
  if (performance.now() < retryAt) return Promise.resolve();
  loading ??= load().catch((error: unknown) => {
    console.error('The separation model could not be loaded', error);
    session = undefined;
    loading = undefined;
    retryAt = performance.now() + RETRY_AFTER_MS;
  });
  return loading;
}

let ready = false;

async function handle(command: SeparationCommand): Promise<SeparationReply> {
  if (command.type === 'load') {
    await ensureLoaded();
    ready = session !== undefined;
    return { voice: undefined };
  }
  if (!ready) {
    void ensureLoaded().then(() => (ready = session !== undefined));
    return { voice: undefined };
  }
  return { voice: await separate(command.withMusic, command.length) };
}

let commands: Promise<void> = Promise.resolve();
self.onmessage = ({ data }: MessageEvent<SeparationCommand>) => {
  commands = commands
    .then(() => handle(data))
    .catch((error: unknown): SeparationReply => {
      console.error('Removing the music failed', error);
      return { voice: undefined };
    })
    .then((reply) => self.postMessage(reply, { transfer: reply.voice ? [reply.voice.buffer] : [] }));
};
