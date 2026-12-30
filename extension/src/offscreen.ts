import { AheadListener, isLastPhraseOf, mayTakeOver } from './ahead-listener.ts';
import type { LoadedModels } from './caption-models.ts';
import { isUnusable, liveWords, losesWords, mayShowLive, wordsAfter, wordsUntil } from './caption-quality.ts';
import { Captioner, isUnderMusic } from './captioner.ts';
import type { SoundDelay } from './delay-line.ts';
import { DelayedCaptions } from './delayed-captions.ts';
import { loadInto } from './load-transcriber.ts';
import {
  describeError,
  epochNow,
  type AheadCommand,
  type AheadSound,
  type Caption,
  type EngineCommand,
  type EngineEvent,
  type EngineSettings,
  type Message,
  type Reply,
  type SpeechSegment,
  type SpeechWorkerCommand,
  type SpeechWorkerEvent,
  type VoiceTurn,
} from './messages.ts';
import { fetchModel } from './model-cache.ts';
import { downloadBytes, modelsFor, type ModelName } from './models.ts';
import { MusicRemover } from './music-remover.ts';
import { PhraseQueue } from './phrase-queue.ts';
import { startSpeechWorker } from './start-speech-worker.ts';
import { TabCapture } from './tab-capture.ts';
import { splitCaption } from './voice-changes.ts';
import { Voices } from './voices.ts';
import { watchGpu } from './webgpu.ts';

/** How long a live caption may wait to learn who says which part. */
const MAX_SPLIT_MS = 600;

const deliver = (event: EngineEvent) => chrome.runtime.sendMessage(event).catch(() => undefined);
const publish = (event: EngineEvent) => void deliver(event);

function sharedPrefixLength(a: string, b: string): number {
  let length = 0;
  while (length < a.length && a[length] === b[length]) length++;
  return length;
}

const newSpeechWorker = () =>
  startSpeechWorker((event) => {
    if (event.type === 'error') speechWorker = undefined;
    session?.onWorkerEvent(event);
  });
/** Started with the document, so that captions start sooner. Missing after an error, until the next session. */
let speechWorker: Worker | undefined = newSpeechWorker();
const tellWorker = (command: SpeechWorkerCommand, transfer: Transferable[] = []) =>
  speechWorker?.postMessage(command, transfer);

const voices = new Voices();
const musicRemover = new MusicRemover();

let modelWork: Promise<unknown> = Promise.resolve();
/** The models can only do one thing at a time, for the sound being played or for the sound read ahead. */
function withModels<T>(task: () => Promise<T>): Promise<T> {
  const result = modelWork.then(task);
  modelWork = result.catch(() => undefined);
  return result;
}

interface Phrase {
  segment: SpeechSegment;
  /** Only for finished phrases. Asked for as soon as they arrive, so that every voice is learned in order. */
  turns?: Promise<VoiceTurn[]>;
  /** Only for finished phrases. Aborts when the next one is finished. */
  nextWaits?: AbortSignal;
}

/** Kept between sessions so that stopping and starting again does not reload the models. */
const loaded: LoadedModels = {};

async function loadModels(models: ModelName[], signal: AbortSignal): Promise<void> {
  for (const model of Object.keys(loaded) as ModelName[]) {
    if (models.includes(model)) continue;
    await loaded[model]!.release();
    delete loaded[model];
  }
  const missing = models.filter((model) => !loaded[model]);
  const totalBytes = downloadBytes(missing);
  const files = [];
  for (const [i, model] of missing.entries()) {
    const earlierBytes = downloadBytes(missing.slice(0, i));
    const report = (modelBytes: number) =>
      publish({ target: 'ui', type: 'downloading', loadedBytes: earlierBytes + modelBytes, totalBytes });
    files.push(await fetchModel(model, report, signal));
  }
  publish({ target: 'ui', type: 'loading' });
  for (const [i, model] of missing.entries()) {
    signal.throwIfAborted();
    await loadInto(loaded, model, files[i]!);
    await watchGpu(onGpuLost);
  }
}

let gpuLost = false;

function onGpuLost(): void {
  gpuLost = true;
  if (session) {
    publish({ target: 'ui', type: 'error', message: 'The graphics card was reset, so captions stopped. Start them again.' });
  }
  enqueue(quit);
}

class Session {
  private readonly cancelled = new AbortController();
  private readonly queue = new PhraseQueue<Phrase>(
    (phrase) => withModels(() => this.caption(phrase)).catch((error: unknown) => this.fail(error)),
    // A weak phrase may come to nothing, and live words must not vanish, so it gets no live preview.
    ({ segment }, signal) =>
      segment.weak
        ? Promise.resolve()
        : withModels(() => this.preview(segment, signal)).catch((error: unknown) => {
            if (!signal.aborted) this.fail(error);
          }),
    ({ segment }) => {
      this.forgetPreview();
      this.show({ target: 'ui', type: 'skipped', seconds: segment.durationSeconds }, segment.startSeconds);
    },
  );
  /** Aborted when a phrase after the newest finished one is finished. */
  private nextFinished = new AbortController();
  private readonly captioner: Captioner;
  /** While it is active, the sound of the tab is not captioned. */
  private ahead: AheadListener | undefined;
  /** Since when the player read ahead is not heard, in seconds of captured sound. */
  private silentSeconds = 0;
  private readonly workerStopped = Promise.withResolvers<void>();
  private listening = false;
  private previewText = '';
  private previewSeconds = 0;
  private previewSpeaker: number | undefined;
  /** Settles once models are loaded and the speech worker is listening. */
  private ready: Promise<void> = Promise.resolve();
  /** While protected sound is played late, its captions wait for it. */
  private delayed = false;
  private readonly held = new DelayedCaptions();

  private constructor(
    private readonly capture: TabCapture,
    private readonly settings: EngineSettings,
    readonly tabId: number,
  ) {
    this.captioner = this.newCaptioner();
    capture.onPlaying((seconds) => {
      for (const event of this.held.due(seconds)) publish(event);
    });
  }

  /** Shown at once, or when its sound comes out of the speakers if that is played late. */
  private show(event: Parameters<DelayedCaptions['add']>[0], startSeconds: number): void {
    if (this.delayed) this.held.add(event, startSeconds);
    else publish(event);
  }

  /** The sound follows the page's protected player: behind it while it plays, waiting while it pauses, emptied by a skip. */
  delaySound(state: SoundDelay, fast: boolean, at: number): void {
    if (state === 'off' || state === 'seeking') this.held.clear();
    this.delayed = state !== 'off';
    this.capture.delay(state, fast, at);
  }

  silence(on: boolean): void {
    this.capture.silence(on);
  }

  followSpeed(speed: number): void {
    this.captioner.speed = speed;
  }

  /** The capture ID expires within seconds, so the tab is captured before any model is downloaded. */
  static async open(streamId: string, settings: EngineSettings, tabId: number, silent: boolean): Promise<Session> {
    let opened: Session | undefined;
    const capture = await TabCapture.open(streamId, silent, () => stopOnly(() => opened));
    const session = (opened = new Session(capture, settings, tabId));
    session.ready = session.prepare().catch((error: unknown) => {
      if (session.cancelled.signal.aborted) return;
      publish({ target: 'ui', type: 'error', message: describeError(error) });
      enqueue(quit);
    });
    return session;
  }

  private async prepare(): Promise<void> {
    const { signal } = this.cancelled;
    speechWorker ??= newSpeechWorker();
    await loadModels(modelsFor(this.settings.model, this.settings.language), signal);
    signal.throwIfAborted();
    this.listening = true;
    voices.reset();
    const audio = this.capture.listen();
    tellWorker({ type: 'start', audio, sampleRate: this.capture.sampleRate }, [audio]);
    publish({ target: 'ui', type: 'listening' });
  }

  onWorkerEvent(event: SpeechWorkerEvent): void {
    if (event.type === 'speech' || event.type === 'preview') this.preferHeard(event.segment);
    const ignored = event.type === 'speech' || event.type === 'preview' || event.type === 'skipped';
    if (ignored && this.ahead?.active) {
      // The phrase is over, so its live words must not stand in for a later one.
      if (event.type === 'speech') this.forgetPreview();
      return;
    }
    switch (event.type) {
      case 'speech':
        this.nextFinished.abort();
        this.nextFinished = new AbortController();
        this.queue.pushFinished({
          segment: event.segment,
          turns: voices.identify(event.segment),
          nextWaits: this.nextFinished.signal,
        });
        break;
      case 'preview':
        this.queue.pushPreview({ segment: event.segment });
        break;
      case 'skipped':
        this.show({ target: 'ui', type: 'skipped', seconds: event.seconds }, this.capture.seconds - event.seconds);
        break;
      case 'stopped':
        this.workerStopped.resolve();
        break;
      case 'error':
        this.workerStopped.resolve();
        publish({
          target: 'ui',
          type: 'error',
          message: `Speech detection failed, so captions stopped. Start them again. (${event.message})`,
        });
        stopOnly(() => this);
    }
  }

  /** While the player read ahead is muted or paused, what is heard comes from another one, and that one is captioned. */
  private preferHeard(heard: SpeechSegment): void {
    const { ahead } = this;
    if (!ahead?.active || ahead.rank === 2 || heard.weak || isLastPhraseOf(this.silentSeconds, heard)) return;
    this.refuse(ahead);
    ahead.pause();
  }

  private refuse({ stream, rank }: Pick<AheadSound, 'stream' | 'rank'>): void {
    publish({ target: 'ui', type: 'ahead-refused', stream, rank });
  }

  private forgetPreview(): void {
    this.previewText = '';
    this.previewSpeaker = undefined;
  }

  redetect(): void {
    this.captioner.redetect();
    this.ahead?.redetect();
  }

  /** The page of the tab hands over sound that has not been played yet. */
  async hearAhead(command: AheadCommand): Promise<void> {
    if (!this.listening) return;
    if (command.type === 'ahead-sound' && this.ahead?.stream !== command.stream) await this.takeOver(command);
    if (this.ahead?.stream !== command.stream) return;
    if (command.type === 'ahead-sound' || command.type === 'ahead-player') {
      if (command.rank < 2 && this.ahead.rank === 2) this.silentSeconds = this.capture.seconds;
      this.ahead.rank = command.rank;
    }
    switch (command.type) {
      case 'ahead-sound':
        return this.ahead.hear(command);
      case 'ahead-pause':
        return this.ahead.pause();
      case 'ahead-end':
        return this.ahead.end();
    }
  }

  /** Moves on to the player this sound belongs to, if it may. The page of the other one is told. */
  private async takeOver(sound: AheadSound): Promise<void> {
    if (this.ahead) {
      if (!mayTakeOver(sound, this.ahead)) {
        // Its page is told once, not for every piece.
        if (!sound.continues) this.refuse(sound);
        return;
      }
      this.refuse(this.ahead);
      await this.ahead.close();
    }
    this.ahead = new AheadListener(sound.stream, this.newCaptioner(), voices, publish, {
      withModels,
      failed: (error) => this.fail(error),
    });
  }

  private newCaptioner(): Captioner {
    return new Captioner(loaded, musicRemover, this.settings, (language) =>
      publish({ target: 'ui', type: 'language', language }),
    );
  }

  /** Ends everything, also when the capture cannot be closed. That error is thrown at the end. */
  async close(): Promise<void> {
    this.cancelled.abort();
    try {
      await this.capture.close();
    } finally {
      await this.finish();
    }
  }

  /** What was heard until now is still captioned. */
  private async finish(): Promise<void> {
    await this.ready;
    if (!this.listening) return;
    await this.ahead?.close();
    tellWorker({ type: 'stop' });
    await this.workerStopped.promise;
    await this.queue.idle();
  }

  private async caption({ segment: heard, turns, nextWaits }: Phrase): Promise<void> {
    if (this.ahead?.active) return this.forgetPreview();
    const written = await this.captioner.write(heard);
    const { segment, result, verdict } = written;
    const { durationSeconds, startSeconds, detectedAt, capped } = segment;
    // Words the viewer has already seen must not vanish, so a bad final result falls back to them,
    // unless they were invented.
    const liveText = liveWords(written, this.previewText);
    const coverage = durationSeconds / this.previewSeconds;
    const unusable = isUnusable(verdict);
    const keepLive = unusable || losesWords(result.text, liveText, coverage);
    // The next phrase has the words after a cut again.
    const liveUntilCut = capped ? wordsUntil(liveText, coverage) : liveText;
    const text = keepLive ? liveWords(written, liveUntilCut) : result.text;
    const liveRest = capped ? wordsAfter(keepLive ? liveUntilCut : text, liveText) : '';
    const uncertain = keepLive || verdict === 'uncertain';
    const heardTurns = (await turns) ?? [];
    this.forgetPreview();
    // The live words have no times, so there is no telling where a change falls in them.
    const parts = keepLive
      ? splitCaption([], heardTurns, durationSeconds)
      : await this.captioner.split(written, heardTurns, AbortSignal.any([nextWaits!, AbortSignal.timeout(MAX_SPLIT_MS)]), true);
    this.captioner.remember(written, keepLive && !unusable ? 'uncertain' : verdict);
    if (text !== '') {
      const { language } = result;
      const latencyMs = epochNow() - detectedAt;
      const caption: Caption = { text, uncertain, language, parts, startSeconds, durationSeconds, latencyMs };
      // Not from the latency, because a phrase that was cut had ended up to 4 s before it was detected.
      if (!this.delayed) caption.startedAt = this.capture.playedAt(startSeconds);
      this.show({ target: 'ui', type: 'caption', caption }, startSeconds);
    } else if (verdict === 'garbled') {
      this.show({ target: 'ui', type: 'skipped', seconds: durationSeconds }, startSeconds);
    }
    if (liveRest) {
      this.publishPreview(liveRest, this.previewSeconds - durationSeconds, detectedAt, startSeconds + durationSeconds);
    }
  }

  private async preview(heard: SpeechSegment, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.ahead?.active) return;
    const { segment, guess } = await this.captioner.prepare(heard, signal);
    const [result, speaker] = await Promise.all([
      this.captioner.transcribe(segment, guess, signal, isUnderMusic(heard)),
      this.previewSpeaker ?? voices.recognise(segment),
    ]);
    signal.throwIfAborted();
    this.previewSpeaker = speaker;
    if (!mayShowLive(result, segment.durationSeconds, this.captioner.speed)) return;
    if (losesWords(result.text, this.previewText)) return;
    const isDoubtful = result.averageLogProbability < result.doubtBelow;
    this.publishPreview(result.text, segment.durationSeconds, segment.detectedAt, segment.startSeconds, isDoubtful);
  }

  private publishPreview(text: string, seconds: number, heardAt: number, startSeconds: number, isDoubtful = false): void {
    const stableLength = isDoubtful ? 0 : sharedPrefixLength(text, this.previewText);
    this.previewText = text;
    this.previewSeconds = seconds;
    const latencyMs = epochNow() - heardAt;
    const preview = { text, stableLength, speaker: this.previewSpeaker, latencyMs };
    this.show({ target: 'ui', type: 'preview', preview }, startSeconds);
  }

  private fail(error: unknown): void {
    // A lost graphics card makes what runs on it fail too, and the viewer has been told.
    if (!gpuLost) {
      const message = `Transcription failed, so captions stopped. Start them again. (${describeError(error)})`;
      publish({ target: 'ui', type: 'error', message });
    }
    enqueue(quit);
  }
}

let session: Session | undefined;

async function stop(): Promise<void> {
  if (!session) return;
  try {
    await session.close();
  } catch (error) {
    // Before "stopped", after which the page is told nothing more.
    publish({ target: 'ui', type: 'error', message: describeError(error) });
  }
  // Not earlier, because the speech worker reports to it that it has stopped.
  session = undefined;
  await deliver({ target: 'ui', type: 'stopped' });
}

/**
 * What ends one session must not stop another one that was started meanwhile. Which one it is, is asked when its turn
 * comes, because the sound of the tab can end before the session around it exists.
 */
function stopOnly(ended: () => Session | undefined): void {
  void enqueue(async () => {
    if (session === ended()) await stop();
  });
}

/** onnxruntime cannot leave a broken graphics device, not even with new models. The next start gets a new engine. */
async function quit(): Promise<void> {
  try {
    await stop();
  } finally {
    window.close();
  }
}

async function run(command: EngineCommand): Promise<void> {
  if (command.type === 'redetect') {
    // Another video has other people.
    voices.reset();
    return session?.redetect();
  }
  if (command.type === 'sound-delay') return session?.delaySound(command.state, command.fast, command.at);
  if (command.type === 'speed') return session?.followSpeed(command.speed);
  if (command.type === 'silent') return session?.silence(command.silent);
  if (command.type !== 'start' && command.type !== 'stop') return session?.hearAhead(command);
  await stop();
  if (command.type !== 'start') return;
  session = await Session.open(command.streamId, command.settings, command.tabId, command.silent);
}

let tasks: Promise<void> = Promise.resolve();
function enqueue(task: () => Promise<void>): Promise<void> {
  const result = tasks.then(task);
  tasks = result.catch((error: unknown) =>
    publish({ target: 'ui', type: 'error', message: describeError(error) }),
  );
  return result;
}

chrome.runtime.onMessage.addListener((message: Message, sender, reply: (reply: Reply) => void) => {
  if (message.target !== 'engine') return false;
  // Only pages send from a tab, and only the captioned one may be heard.
  if (sender.tab && sender.tab.id !== session?.tabId) return false;
  enqueue(() => run(message)).then(
    () => reply({ ok: true }),
    (error: unknown) => reply({ ok: false, message: describeError(error) }),
  );
  return true;
});
