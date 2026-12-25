import { isUnusable } from './caption-quality.ts';
import type { Captioner } from './captioner.ts';
import type { AheadSound, EngineEvent, SpeechSegment, SpeechWorkerCommand, SpeechWorkerEvent, VoiceTurn } from './messages.ts';
import { startSpeechWorker } from './start-speech-worker.ts';
import type { Voices } from './voices.ts';

const SAMPLE_RATE = 48_000;

interface Hooks {
  /** Runs a task while nothing else uses the caption models. */
  withModels(task: () => Promise<void>): Promise<void>;
  failed(error: unknown): void;
}

interface Phrase {
  segment: SpeechSegment;
  turns: Promise<VoiceTurn[]>;
}

/**
 * Whether the engine moves on to this sound of another player. One that only loads waits while the present one plays,
 * and of two that play, the last one that started wins. Sound that continues has lost its start, which was refused or
 * replaced.
 */
export const mayTakeOver = (sound: Pick<AheadSound, 'playing' | 'continues'>, present: { playing: boolean }) =>
  !sound.continues && (sound.playing || !present.playing);

/** Captions one video from sound that the page has downloaded but not played yet. Times are positions in the video. */
export class AheadListener {
  active = false;
  /** Whether the player of this video plays, as its page last told. */
  playing = false;
  private readonly worker = startSpeechWorker((event) => this.onWorkerEvent(event));
  /** Old stretches the worker has not finished with. What it finds in them is ignored. */
  private abandoned = 0;
  private listening = false;
  private startSeconds = 0;
  private stretch = 0;
  private last: AheadSound | undefined;
  private decoding: Promise<void> = Promise.resolve();
  /** The page hands over at most half a minute ahead, so this stays short. */
  private waiting: Phrase[] = [];
  private captioning: Promise<void> | undefined;
  private unreadable = false;

  constructor(
    readonly stream: string,
    readonly captioner: Captioner,
    private readonly voices: Voices,
    private readonly publish: (event: EngineEvent) => void,
    private readonly hooks: Hooks,
  ) {}

  hear(sound: AheadSound): void {
    this.playing = sound.playing;
    if (this.unreadable) return;
    if (!sound.continues || !this.listening) {
      this.abandon();
      this.startSeconds = sound.startSeconds;
      this.listening = true;
      this.tell({ type: 'start', sampleRate: SAMPLE_RATE });
    }
    this.active = true;
    const before = sound.continues ? this.last : sound.before;
    this.last = sound;
    const { stretch } = this;
    this.decoding = this.decoding
      .then(async () => {
        if (stretch !== this.stretch) return;
        const [left, right] = await decode(sound, before);
        if (stretch === this.stretch) this.tell({ type: 'hear', left, right }, [left.buffer, right.buffer]);
      })
      .catch((error: unknown) => this.giveUp(error));
  }

  /** The video ends here, so the last phrase is complete. */
  end(): void {
    const { stretch } = this;
    this.decoding = this.decoding.then(() => {
      if (stretch === this.stretch && this.listening) this.tell({ type: 'stop' });
    });
  }

  /** The sound being played is not here, so the tab has to be listened to instead. */
  pause(): void {
    this.active = false;
    this.abandon();
  }

  async close(): Promise<void> {
    this.active = false;
    this.stretch++;
    this.waiting = [];
    this.worker.terminate();
    await this.captioning;
  }

  /** Live captions take over for the rest of this video. */
  private giveUp(error: unknown): void {
    console.error('The sound of this video cannot be read ahead', error);
    this.unreadable = true;
    this.pause();
  }

  private abandon(): void {
    this.stretch++;
    this.waiting = [];
    this.captioner.interrupt();
    if (!this.listening) return;
    this.listening = false;
    this.abandoned++;
    this.tell({ type: 'abandon' });
  }

  private onWorkerEvent(event: SpeechWorkerEvent): void {
    if (event.type === 'error') return this.giveUp(event.message);
    if (event.type === 'abandoned') this.abandoned--;
    if (event.type === 'stopped' && this.abandoned === 0) this.listening = false;
    if (event.type !== 'speech' || this.abandoned > 0) return;
    const segment = { ...event.segment, startSeconds: this.startSeconds + event.segment.startSeconds };
    this.waiting.push({ segment, turns: this.voices.identify(segment) });
    this.captioning ??= this.captionAll()
      .catch((error: unknown) => this.hooks.failed(error))
      .finally(() => (this.captioning = undefined));
  }

  private async captionAll(): Promise<void> {
    while (this.waiting.length > 0) await this.hooks.withModels(() => this.captionNext());
  }

  private async captionNext(): Promise<void> {
    // Lines that come later help to find the language of the first ones.
    for (const { segment } of [...this.waiting]) await this.captioner.learnLanguage(segment);
    const phrase = this.waiting.shift();
    if (phrase) await this.caption(phrase);
  }

  private async caption({ segment: heard, turns }: Phrase): Promise<void> {
    const { stretch } = this;
    const written = await this.captioner.write(heard);
    const { result, verdict } = written;
    const { text, language } = result;
    const { startSeconds, durationSeconds } = heard;
    const parts = await this.captioner.split(written, await turns);
    if (stretch === this.stretch) this.captioner.remember(written, verdict);
    if (isUnusable(verdict) && verdict !== 'garbled') return;
    const uncertain = verdict === 'uncertain';
    this.publish({
      target: 'ui',
      type: 'upcoming',
      stream: this.stream,
      startSeconds,
      endSeconds: startSeconds + durationSeconds,
      event:
        verdict === 'garbled'
          ? { target: 'ui', type: 'skipped', seconds: durationSeconds }
          : {
              target: 'ui',
              type: 'caption',
              caption: { text, uncertain, language, parts, startSeconds, durationSeconds, latencyMs: 0 },
            },
    });
  }

  private tell(command: SpeechWorkerCommand, transfer: Transferable[] = []): void {
    this.worker.postMessage(command, transfer);
  }
}

/** Decodes a piece after the one before it, because Opus needs some earlier sound to start cleanly. */
async function decode(sound: AheadSound, before: Pick<AheadSound, 'bytes' | 'startSeconds'> | undefined) {
  const parts = [sound.init, ...(before ? [before.bytes] : []), sound.bytes].map((text) => Uint8Array.fromBase64(text));
  const file = new Uint8Array(await new Blob(parts).arrayBuffer());
  const audio = await new OfflineAudioContext(2, SAMPLE_RATE, SAMPLE_RATE).decodeAudioData(file.buffer);
  const skipped = before ? Math.round((sound.startSeconds - before.startSeconds) * SAMPLE_RATE) : 0;
  const channel = (index: number) => audio.getChannelData(index).slice(skipped);
  return [channel(0), channel(audio.numberOfChannels - 1)] as const;
}
