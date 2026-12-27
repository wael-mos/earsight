// Runs inside the extension for `bun run accuracy`. Feeds whole recordings through the real speech worker and
// captions every phrase the way offscreen.ts captions finished ones, without the live words.
import type { LoadedModels } from './caption-models.ts';
import { isUnusable } from './caption-quality.ts';
import { Captioner, type Written } from './captioner.ts';
import { AHEAD_SECONDS } from './earlier-phrases.ts';
import { loadInto } from './load-transcriber.ts';
import type { SpeechSegment, SpeechWorkerCommand, SpeechWorkerEvent } from './messages.ts';
import { modelsFor, type ModelName } from './models.ts';
import { separation_samples } from '../../rust-dsp/pkg/dsp_core.js';
import { MusicRemover } from './music-remover.ts';
import { SAMPLE_RATE as MODEL_RATE } from './recent-audio.ts';

const SAMPLE_RATE = 48_000;
const BLOCK = 1536;
const BLOCKS_PER_BURST = 16;
const BURST_INTERVAL_MS = 35;
const CLOSING_SILENCE_SECONDS = 2;
const SETTLE_MS = 1500;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchOk(url: string): Promise<Response> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${response.status} for ${url}`);
  return response;
}

async function cutIntoPhrases(clipUrl: string): Promise<SpeechSegment[]> {
  const encoded = await (await fetchOk(clipUrl)).arrayBuffer();
  const clip = await new OfflineAudioContext(2, SAMPLE_RATE, SAMPLE_RATE).decodeAudioData(encoded);
  const left = new Float32Array(clip.length + CLOSING_SILENCE_SECONDS * SAMPLE_RATE);
  const right = left.slice();
  left.set(clip.getChannelData(0));
  right.set(clip.getChannelData(clip.numberOfChannels - 1));

  const worker = new Worker('speech-worker.js', { type: 'module' });
  const tell = (command: SpeechWorkerCommand, transfer: Transferable[] = []) => worker.postMessage(command, transfer);
  const phrases: SpeechSegment[] = [];
  const stopped = new Promise<void>((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<SpeechWorkerEvent>) => {
      if (data.type === 'speech') phrases.push(data.segment);
      else if (data.type === 'skipped') reject(new Error(`The speech worker skipped ${data.seconds} s of audio.`));
      else if (data.type === 'error') reject(new Error(data.message));
      else if (data.type === 'stopped') resolve();
    };
  });
  const { port1, port2 } = new MessageChannel();
  tell({ type: 'start', audio: port2, sampleRate: SAMPLE_RATE }, [port2]);

  const feed = async () => {
    await pause(SETTLE_MS);
    for (let start = 0, block = 1; start < left.length; start += BLOCK, block++) {
      port1.postMessage([left.slice(start, start + BLOCK), right.slice(start, start + BLOCK)]);
      if (block % BLOCKS_PER_BURST === 0) await pause(BURST_INTERVAL_MS);
    }
    await pause(SETTLE_MS);
    tell({ type: 'stop' });
    await stopped;
  };
  try {
    await Promise.race([feed(), stopped]);
  } finally {
    worker.terminate();
  }
  return phrases;
}

/** Cuts given stretches out of a recording, skipping speech detection. With `removeMusic`, each carries the music remover's window ending with it, as the speech worker gives a phrase under music. */
async function cutSpans(clipUrl: string, spans: [number, number][], removeMusic: boolean): Promise<SpeechSegment[]> {
  const encoded = await (await fetchOk(clipUrl)).arrayBuffer();
  const clip = await new OfflineAudioContext(1, MODEL_RATE, MODEL_RATE).decodeAudioData(encoded);
  const mono = new Float32Array(clip.length);
  for (let channel = 0; channel < clip.numberOfChannels; channel++) {
    clip.getChannelData(channel).forEach((value, i) => (mono[i]! += value / clip.numberOfChannels));
  }
  return spans.map(([startSeconds, durationSeconds]) => {
    const end = Math.min(mono.length, Math.round((startSeconds + durationSeconds) * MODEL_RATE));
    const samples = mono.slice(Math.round(startSeconds * MODEL_RATE), end);
    const withMusic = new Float32Array(separation_samples());
    const before = mono.subarray(Math.max(0, end - withMusic.length), end);
    withMusic.set(before, withMusic.length - before.length);
    return { samples, startSeconds, durationSeconds, capped: false, detectedAt: Date.now(), ...(removeMusic && { withMusic }) };
  });
}

async function loadModels(modelsUrl: string, choice: ModelName, languages: (string | undefined)[]): Promise<LoadedModels> {
  const loaded: LoadedModels = {};
  for (const model of new Set(languages.flatMap((language) => modelsFor(choice, language)))) {
    const files = {
      bytes: async (path: string) => new Uint8Array(await (await fetchOk(`${modelsUrl}/${model}/${path}`)).arrayBuffer()),
      json: async (path: string) => (await fetchOk(`${modelsUrl}/${model}/${path}`)).json(),
    };
    await loadInto(loaded, model, files);
  }
  return loaded;
}

interface Clip {
  url: string;
  language?: string;
}

async function captionAll<T extends Clip>(
  modelsUrl: string,
  choice: ModelName,
  clips: T[],
  phrasesOf: (clip: T) => Promise<SpeechSegment[]>,
  ahead = false,
) {
  const loaded = await loadModels(modelsUrl, choice, clips.map(({ language }) => language));
  const musicRemover = new MusicRemover();
  await musicRemover.load();
  const captions = [];
  for (const clip of clips) captions.push(await captionPhrases(loaded, musicRemover, choice, clip.language, await phrasesOf(clip), ahead));
  for (const transcriber of Object.values(loaded)) await transcriber.release();
  return captions;
}

/** Clips without a language are captioned in automatic mode. With `ahead`, as sound read ahead is, when every phrase is improved as late as possible. */
export function captionClips(modelsUrl: string, choice: ModelName, clips: Clip[], ahead = false) {
  return captionAll(modelsUrl, choice, clips, ({ url }) => cutIntoPhrases(url), ahead);
}

/** Lab use: captions the given stretches (start and length in seconds), to tell what detection misses from what the caption model cannot read. */
export function captionSpans(modelsUrl: string, choice: ModelName, clips: (Clip & { spans: [number, number][]; removeMusic: boolean })[]) {
  return captionAll(modelsUrl, choice, clips, ({ url, spans, removeMusic }) => cutSpans(url, spans, removeMusic));
}

const textOf = ({ result, verdict }: Written) => (isUnusable(verdict) ? '' : result.text);

async function captionPhrases(
  loaded: LoadedModels,
  musicRemover: MusicRemover,
  choice: ModelName,
  chosen: string | undefined,
  phrases: SpeechSegment[],
  ahead: boolean,
) {
  const captioner = new Captioner(loaded, musicRemover, chosen ? { model: choice, language: chosen } : { model: choice });
  const firsts: { written: Written; firstMs: number }[] = [];
  const writeUntil = async (seconds: number) => {
    for (const phrase of phrases.slice(firsts.length)) {
      if (phrase.startSeconds > seconds) return;
      const startedAt = performance.now();
      const written = await captioner.write(phrase);
      captioner.remember(written, written.verdict);
      firsts.push({ written, firstMs: performance.now() - startedAt });
    }
  };
  const captions = [];
  for (const [index, phrase] of phrases.entries()) {
    await writeUntil(phrase.startSeconds + (ahead ? AHEAD_SECONDS : 0));
    const { written, firstMs } = firsts[index]!;
    const startedAt = performance.now();
    const better = ahead ? await captioner.improve(written, phrases.slice(index + 1)) : undefined;
    if (better) captioner.correct(better);
    const { result, verdict, retried } = better ?? written;
    const { language, averageLogProbability } = result;
    const text = textOf(better ?? written);
    const ms = firstMs + performance.now() - startedAt;
    const { startSeconds, durationSeconds } = phrase;
    const withMusic = phrase.withMusic !== undefined;
    const firstText = ahead ? textOf(written) : undefined;
    captions.push({ startSeconds, durationSeconds, withMusic, verdict, retried, ms, language, averageLogProbability, text, firstText });
  }
  return captions;
}
