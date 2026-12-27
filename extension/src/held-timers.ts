/** What was almost over when the timers were held still gets this long afterwards. */
const MIN_LEFT_MS = 1_000;

interface Waiting {
  callback: () => void;
  leftMs: number;
  startedAt: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** Timers that can be held together, and go on later with the time each had left. */
export class HeldTimers {
  private readonly waiting = new Set<Waiting>();
  private held = false;

  /** While held, the time only starts to run afterwards. */
  run(callback: () => void, ms: number): void {
    const waiting: Waiting = { callback, leftMs: ms, startedAt: 0, timer: undefined };
    this.waiting.add(waiting);
    if (!this.held) this.start(waiting);
  }

  hold(held: boolean): void {
    if (held === this.held) return;
    this.held = held;
    if (held) {
      for (const waiting of this.waiting) {
        clearTimeout(waiting.timer);
        waiting.leftMs -= performance.now() - waiting.startedAt;
      }
      return;
    }
    // All move by the same time, so that two that were almost due do not run at once.
    const later = Math.max(0, MIN_LEFT_MS - Math.min(...[...this.waiting].map(({ leftMs }) => leftMs)));
    for (const waiting of this.waiting) {
      waiting.leftMs += later;
      this.start(waiting);
    }
  }

  clear(): void {
    for (const { timer } of this.waiting) clearTimeout(timer);
    this.waiting.clear();
  }

  private start(waiting: Waiting): void {
    waiting.startedAt = performance.now();
    waiting.timer = setTimeout(() => {
      this.waiting.delete(waiting);
      waiting.callback();
    }, waiting.leftMs);
  }
}
