import * as ort from 'onnxruntime-web/wasm';
import initDsp, { voice_features } from '../../rust-dsp/pkg/dsp_core.js';
import type { VoiceTurn, VoiceWorkerCommand, VoiceWorkerReply } from './messages.ts';
import { RecentAudio, SAMPLE_RATE } from './recent-audio.ts';
import { audioOf, findRuns, likeliestClasses } from './voice-changes.ts';
import { VoiceTracker } from './voice-tracker.ts';

const FEATURE_BINS = 80;
const asset = (path: string) => new URL(path, self.location.href).href;

ort.env.wasm.wasmPaths = asset('ort/');
ort.env.wasm.numThreads = 1;

const load = (path: string) => ort.InferenceSession.create(asset(path), { executionProviders: ['wasm'] });
const voiceModel = load('voices.onnx');
const changeModel = load('voice-changes.onnx');
const dsp = initDsp({ module_or_path: asset('dsp_core_bg.wasm') });
const tracker = new VoiceTracker();
let recent = new RecentAudio();

async function run(model: Promise<ort.InferenceSession>, data: Float32Array, dims: number[]): Promise<ort.Tensor> {
  const session = await model;
  const output = await session.run({ [session.inputNames[0]!]: new ort.Tensor('float32', data, dims) });
  return output[session.outputNames[0]!]!;
}

async function embed(samples: Float32Array): Promise<Float32Array> {
  await dsp;
  const features = voice_features(samples);
  const output = await run(voiceModel, features, [1, features.length / FEATURE_BINS, FEATURE_BINS]);
  return output.data as Float32Array;
}

/** Which of the model's voices speaks in each frame of a phrase. */
async function voicesIn(samples: Float32Array, startSeconds: number): Promise<number[]> {
  const heard = recent.add(samples, startSeconds);
  const scores = await run(changeModel, heard, [1, 1, heard.length]);
  const frames = likeliestClasses(scores.data as Float32Array, scores.dims[2]!);
  return frames.slice(Math.round(frames.length * (1 - samples.length / heard.length)));
}

/** Recognises every voice by its own words, because a mix of two voices resembles neither and would be remembered. */
async function identify(samples: Float32Array, startSeconds: number): Promise<VoiceTurn[]> {
  const frames = await voicesIn(samples, startSeconds).catch((error: unknown) => {
    console.error('Finding voice changes failed', error);
    // As if one voice spoke all the time.
    return [1];
  });
  const runs = findRuns(frames, samples.length / SAMPLE_RATE);
  if (runs.length < 2) {
    // The phrase itself is longer, because it has silence around the words.
    const speechSeconds = runs[0] ? audioOf(runs[0].voice, samples, frames).length / SAMPLE_RATE : 0;
    return [{ startSeconds: 0, speaker: tracker.identify(await embed(samples), speechSeconds) }];
  }

  const parts = [...new Set(runs.map(({ voice }) => voice))]
    .map((voice) => ({ voice, audio: audioOf(voice, samples, frames) }))
    .sort((a, b) => b.audio.length - a.audio.length);
  const speakers = new Map<number, number | undefined>();
  for (const { voice, audio } of parts) {
    const taken = new Set(speakers.values());
    speakers.set(voice, tracker.identify(await embed(audio), audio.length / SAMPLE_RATE, taken));
  }
  return runs.map((turn, i) => ({
    startSeconds: i === 0 ? 0 : (runs[i - 1]!.endSeconds + turn.startSeconds) / 2,
    speaker: speakers.get(turn.voice),
  }));
}

async function handle(command: VoiceWorkerCommand): Promise<void> {
  if (command.type === 'reset') {
    tracker.reset();
    recent = new RecentAudio();
    return;
  }
  const answer =
    command.type === 'identify'
      ? identify(command.samples, command.startSeconds)
      : embed(command.samples).then((embedding) => [{ startSeconds: 0, speaker: tracker.recognise(embedding) }]);
  // Captions are still useful without speaker marks, so a failure only leaves this phrase unmarked.
  const turns = await answer.catch((error: unknown) => {
    console.error('Voice recognition failed', error);
    return [];
  });
  self.postMessage({ turns } satisfies VoiceWorkerReply);
}

let commands: Promise<void> = Promise.resolve();
self.onmessage = ({ data }: MessageEvent<VoiceWorkerCommand>) => {
  commands = commands.then(() => handle(data));
};
