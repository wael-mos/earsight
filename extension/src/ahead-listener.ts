import { isUnusable } from './caption-quality.ts';
import type { Captioner, Written } from './captioner.ts';
import { AHEAD_SECONDS } from './earlier-phrases.ts';
import { writerOf } from './language-lock.ts';
import type {
  AheadSound,
  CaptionPart,
  EngineEvent,
  SpeechSegment,
  SpeechWorkerCommand,
  SpeechWorkerEvent,
  VoiceTurn,
} from './messages.ts';
import type { PlayerRank } from './player-state.ts';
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

/** A phrase with its first version, which may still get better words. */
interface Line {
  heard: SpeechSegment;
  written: Written;
  turns: VoiceTurn[];
  parts: CaptionPart[];
}

/**
 * Whether the engine moves on to this sound of another player. One that is heard goes before a muted one, and a muted
 * one before one that only loads. Of two alike, the last one that started wins. Sound that continues has lost its
 * start, which was refused or replaced.
 */
export const mayTakeOver = (sound: Pick<AheadSound, 'rank' | 'continues'>, present: { rank: PlayerRank }) =>
  !sound.continues && sound.rank >= present.rank;

/** What was heard of a player reaches the end of a phrase this much later, with the silence that ended the phrase. */
const LAST_WORDS_SECONDS = 1;

/**
 * Whether a phrase that was heard holds the last words of a player that went silent at this moment. One that goes on for
 * longer is of another player, even if it seems to begin earlier, because phrases start with a moment of what came before.
 */
export const isLastPhraseOf = (silentSeconds: number, { startSeconds, durationSeconds }: Pick<SpeechSegment, 'startSeconds' | 'durationSeconds'>) =>
  startSeconds <= silentSeconds && startSeconds + durationSeconds < silentSeconds + LAST_WORDS_SECONDS;

/** Captions one video from sound that the page has downloaded but not played yet. Times are positions in the video. */
export class AheadListener {
  active = false;
  /** What the player of this video does, as its page last told. */
  rank: PlayerRank = 0;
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
  /** In the order of the video, from the first one to improve. The ones after a line are the sound that follows it. */
  private lines: Line[] = [];
  /** The first versions of all lines that may still be ahead of the viewer, also of those that were not sent. */
  private recent: Line[] = [];
  /** Lines written in a wrong language before the right one was found, in the order of the video. */
  private outdated: Line[] = [];
  /** Stops the improving or writing again that runs now, if any. */
  private improving = new AbortController();
  private unreadable = false;

  constructor(
    readonly stream: string,
    readonly captioner: Captioner,
    private readonly voices: Voices,
    private readonly publish: (event: EngineEvent) => void,
    private readonly hooks: Hooks,
  ) {}

  hear(sound: AheadSound): void {
    // Sound that continues after a pause was sent before its page knew that another player is captioned.
    if (this.unreadable || (sound.continues && !this.active)) return;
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

  /** Finds the language again. */
  redetect(): void {
    this.dropLines();
    this.captioner.redetect();
  }

  async close(): Promise<void> {
    this.active = false;
    this.stretch++;
    this.waiting = [];
    this.dropLines();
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
    this.dropLines();
    this.captioner.interrupt();
    if (!this.listening) return;
    this.listening = false;
    this.abandoned++;
    this.tell({ type: 'abandon' });
  }

  /** They keep their first version. */
  private dropLines(): void {
    this.lines = [];
    this.recent = [];
    this.outdated = [];
    this.improving.abort();
  }

  private onWorkerEvent(event: SpeechWorkerEvent): void {
    if (event.type === 'error') return this.giveUp(event.message);
    if (event.type === 'abandoned') this.abandoned--;
    if (event.type === 'stopped' && this.abandoned === 0) this.listening = false;
    if (event.type !== 'speech' || this.abandoned > 0) return;
    const segment = { ...event.segment, startSeconds: this.startSeconds + event.segment.startSeconds };
    this.waiting.push({ segment, turns: this.voices.identify(segment) });
    // A first version never waits for better words of another line, which gets them later.
    this.improving.abort();
    this.captioning ??= this.captionAll()
      .catch((error: unknown) => this.hooks.failed(error))
      .finally(() => (this.captioning = undefined));
  }

  private async captionAll(): Promise<void> {
    while (this.waiting.length > 0 || this.outdated.length > 0 || this.lines.length > 1) {
      await this.hooks.withModels(() => {
        if (this.waiting.length > 0) return this.captionNext();
        const [outdated] = this.outdated;
        return outdated ? this.rewrite(outdated) : this.improveNext();
      });
    }
  }

  private async captionNext(): Promise<void> {
    // Lines that come later help to find the language of the first ones.
    for (const { segment } of [...this.waiting]) await this.captioner.learnLanguage(segment);
    const phrase = this.waiting.shift();
    if (phrase) await this.caption(phrase);
  }

  private async caption({ segment: heard, turns }: Phrase): Promise<void> {
    const { stretch, lines } = this;
    const written = await this.captioner.write(heard);
    const heardTurns = await turns;
    const parts = await this.captioner.split(written, heardTurns);
    // After a skip the page asks for this place again once the viewer is back, unless it thinks it has the line.
    if (stretch !== this.stretch) return;
    this.captioner.remember(written, written.verdict);
    this.publishLine(written, parts);
    // Unless the lines were dropped meanwhile.
    if (lines !== this.lines) return;
    const line = { heard, written, turns: heardTurns, parts };
    this.keep(line);
    if (!written.languageFound) return;
    // Not by `result.model`, because Whisper also writes English while the language is a guess.
    const writer = writerOf(written.result.language);
    this.outdated = this.recent.filter((before) => writerOf(before.written.result.language) !== writer);
    this.lines = this.lines.filter((kept) => !this.outdated.includes(kept));
  }

  /** Also drops the lines for which better words would come too late, so the lists stay short on a slow card. */
  private keep(line: Line): void {
    const newest = this.waiting.at(-1)?.segment ?? line.heard;
    const isInTime = ({ heard }: Line) => heard.startSeconds >= newest.startSeconds - AHEAD_SECONDS;
    this.lines = [...this.lines, line].filter(isInTime);
    this.recent = [...this.recent, line].filter(isInTime);
  }

  /** Writes the first outdated line in the language that was found. If interrupted, it stays the first. */
  private rewrite({ heard, written, turns }: Line): Promise<void> {
    return this.untilInterrupted(async (signal) => {
      try {
        const again = await this.captioner.again(heard, signal);
        const parts = await this.captioner.split(again, turns, signal);
        signal.throwIfAborted();
        if (!isUnusable(again.verdict)) this.publishLine(again, parts, true);
        // The wrong words must not stay. Where nothing was sent, nothing has to go.
        else if (written.verdict !== 'rejected') this.publishLine({ ...again, verdict: 'garbled' }, parts, true);
      } finally {
        // Also after an error, or it would be tried forever.
        if (!signal.aborted) this.outdated.shift();
      }
    });
  }

  /** Gives the first line better words, with the sound of the ones after it. If interrupted, it stays the first. */
  private async improveNext(): Promise<void> {
    const [line, ...later] = this.lines;
    // A skip may have dropped them while this waited for the models.
    if (!line) return;
    const { written, turns, parts } = line;
    await this.untilInterrupted(async (signal) => {
      const better = await this.captioner.improve(written, later.map(({ heard }) => heard), signal);
      const isSameText = !better || better.result.text === written.result.text;
      const betterParts = isSameText ? parts : await this.captioner.split(better, turns, signal);
      signal.throwIfAborted();
      this.lines.shift();
      if (!better) return;
      this.captioner.correct(better);
      this.publishLine(better, betterParts, true);
    });
  }

  /** Runs work that a new phrase or a skip interrupts. */
  private async untilInterrupted(work: (signal: AbortSignal) => Promise<void>): Promise<void> {
    this.improving = new AbortController();
    const { signal } = this.improving;
    try {
      await work(signal);
    } catch (error) {
      if (error !== signal.reason) throw error;
    }
  }

  private publishLine({ segment, result, verdict }: Written, parts: CaptionPart[], improved = false): void {
    if (isUnusable(verdict) && verdict !== 'garbled') return;
    const { text, language } = result;
    const { startSeconds, durationSeconds } = segment;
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
      ...(improved && { improved }),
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
