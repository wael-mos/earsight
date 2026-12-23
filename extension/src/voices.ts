import type { SpeechSegment, VoiceTurn, VoiceWorkerCommand, VoiceWorkerReply } from './messages.ts';

// Shorter audio says too little about the voice.
const MIN_SECONDS = 1;
const MIN_LIVE_SECONDS = 1.5;
const MAX_OVERLAP_SECONDS = 1;
const UNMARKED: VoiceWorkerReply = { turns: [] };

/** Tells which of the voices heard so far speaks in a segment, without holding up the captions' own workers. */
export class Voices {
  private readonly worker = new Worker('voice-worker.js', { type: 'module' });
  /** The worker answers in order. */
  private readonly waiting: ((reply: VoiceWorkerReply) => void)[] = [];
  private failed = false;
  private heardUntil = 0;
  private shift = 0;

  constructor() {
    this.worker.onmessage = ({ data }: MessageEvent<VoiceWorkerReply>) => this.waiting.shift()?.(data);
    // Captions wait for these answers, so without a worker they must carry on unmarked.
    this.worker.onerror = (event) => {
      console.error('The voice worker failed', event.message);
      this.failed = true;
      for (const answer of this.waiting.splice(0)) answer(UNMARKED);
    };
  }

  reset(): void {
    this.heardUntil = 0;
    this.shift = 0;
    this.tell({ type: 'reset' });
  }

  /** Who speaks when in a finished phrase, or nothing when it is too short to tell. Call once per phrase, in order. */
  async identify({ durationSeconds, samples, startSeconds }: SpeechSegment): Promise<VoiceTurn[]> {
    if (durationSeconds < MIN_SECONDS) return [];
    // After a skip back in the video the times start over, but the worker's window only moves forward.
    if (startSeconds + this.shift < this.heardUntil - MAX_OVERLAP_SECONDS) this.shift = this.heardUntil - startSeconds;
    const start = startSeconds + this.shift;
    this.heardUntil = start + durationSeconds;
    return (await this.ask({ type: 'identify', samples, startSeconds: start })).turns;
  }

  /** The speaker of a phrase in progress, or undefined when it is too early to tell or the voice is new. */
  async recognise({ durationSeconds, samples }: SpeechSegment): Promise<number | undefined> {
    if (durationSeconds < MIN_LIVE_SECONDS) return undefined;
    return (await this.ask({ type: 'recognise', samples })).turns[0]?.speaker;
  }

  private async ask(command: VoiceWorkerCommand): Promise<VoiceWorkerReply> {
    if (this.failed) return UNMARKED;
    return new Promise((resolve) => {
      this.waiting.push(resolve);
      this.tell(command);
    });
  }

  private tell(command: VoiceWorkerCommand): void {
    this.worker.postMessage(command);
  }
}
