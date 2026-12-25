import { FAST_RATE, SOUND_DELAY_SECONDS } from './delay-line.ts';

/** How much of a song a player runs through until it is the whole delay ahead of what is heard. */
export const FAST_SECONDS = (SOUND_DELAY_SECONDS * FAST_RATE) / (FAST_RATE - 1);

type Player = Pick<HTMLMediaElement, 'currentTime' | 'playbackRate' | 'dispatchEvent'>;

/** Asks the page script for a speed, because the page itself would soon set its own again. */
const ask = (player: Player, rate: number | undefined) =>
  player.dispatchEvent(new CustomEvent('earsight-rate', { detail: rate }));

/**
 * Lets a protected player run fast until it is far enough ahead of what is heard. Whatever happens, it must get its own
 * speed back: only the sound the engine plays is at normal speed meanwhile.
 */
export class HeadStart {
  private player: Player | undefined;
  /** Seconds of sound that ran fast since the last start or skip, without the present run. */
  private ran = 0;
  private from = 0;

  /** Whether this player runs fast now. */
  isFast(player: Player): boolean {
    return this.player === player && player.playbackRate === FAST_RATE;
  }

  /** Starts it, or lets it go on. Does nothing for a player that is ahead already or has a speed of its own. */
  run(player: Player): void {
    if (this.isFast(player)) return;
    this.stop();
    if (this.ran >= FAST_SECONDS || player.playbackRate !== 1) return;
    ask(player, FAST_RATE);
    this.player = player;
    this.from = player.currentTime;
    // Nobody answers in a page without the page script.
    if (!this.isFast(player)) this.stop();
  }

  /** Whether the player has just become far enough ahead. It then runs at normal speed again. */
  isDone(player: Player): boolean {
    if (this.player !== player || this.ran + player.currentTime - this.from < FAST_SECONDS) return false;
    this.stop();
    return true;
  }

  /** Gives the player its speed back. What it is ahead by now is kept. */
  stop(): void {
    if (!this.player) return;
    this.ran += Math.max(0, this.player.currentTime - this.from);
    ask(this.player, undefined);
    this.player = undefined;
  }

  /** What it was ahead by is gone, as after a skip. */
  reset(): void {
    this.stop();
    this.ran = 0;
  }
}
