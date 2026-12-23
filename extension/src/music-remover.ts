import type { SeparationCommand, SeparationReply, SpeechSegment } from './messages.ts';

const UNCHANGED: SeparationReply = { voice: undefined };

/** Takes the music out of phrases it covers. Until the model is there, or when it fails, phrases stay as they are. */
export class MusicRemover {
  private readonly worker = new Worker('separation-worker.js', { type: 'module' });
  /** The worker answers in order. */
  private readonly waiting: ((reply: SeparationReply) => void)[] = [];
  private failed = false;

  constructor() {
    this.worker.onmessage = ({ data }: MessageEvent<SeparationReply>) => this.waiting.shift()?.(data);
    this.worker.onerror = (event) => {
      console.error('The separation worker failed', event.message);
      this.failed = true;
      for (const answer of this.waiting.splice(0)) answer(UNCHANGED);
    };
  }

  /** Waits for the model, which otherwise starts loading with the first phrase that needs it. */
  async load(): Promise<void> {
    await this.ask({ type: 'load' });
  }

  async clean(segment: SpeechSegment): Promise<SpeechSegment> {
    const { withMusic, ...phrase } = segment;
    if (!withMusic) return segment;
    const { voice } = await this.ask({ type: 'separate', withMusic, length: phrase.samples.length }, [withMusic.buffer]);
    return voice ? { ...phrase, samples: voice } : phrase;
  }

  private async ask(command: SeparationCommand, transfer: Transferable[] = []): Promise<SeparationReply> {
    if (this.failed) return UNCHANGED;
    return new Promise((resolve) => {
      this.waiting.push(resolve);
      this.worker.postMessage(command, transfer);
    });
  }
}
