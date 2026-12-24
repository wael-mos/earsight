import type { EngineEvent } from './messages.ts';

type Shown = Extract<EngineEvent, { type: 'caption' | 'preview' | 'skipped' }>;

/** Lines appear a moment early, so that there is time to read them before singing, as for sound read ahead. */
export const EARLY_SECONDS = 0.5;

/**
 * Live captions of sound that is played late, held until their sound comes out. Times are seconds of captured sound.
 * A finished caption takes the place of the previews of its phrase that are still waiting.
 */
export class DelayedCaptions {
  private waiting: { due: number; event: Shown }[] = [];

  add(event: Shown, startSeconds: number): void {
    const due = startSeconds - EARLY_SECONDS;
    if (event.type === 'caption') {
      const end = due + event.caption.durationSeconds;
      this.waiting = this.waiting.filter((held) => held.event.type !== 'preview' || held.due < due || held.due >= end);
    }
    const at = this.waiting.findIndex((held) => held.due > due);
    this.waiting.splice(at === -1 ? this.waiting.length : at, 0, { due, event });
  }

  /** What is due now that the sound of `playingSeconds` is being played. */
  due(playingSeconds: number): Shown[] {
    const count = this.waiting.findIndex((held) => held.due > playingSeconds);
    return this.waiting.splice(0, count === -1 ? this.waiting.length : count).map(({ event }) => event);
  }

  clear(): void {
    this.waiting = [];
  }
}
