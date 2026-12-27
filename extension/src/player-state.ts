/** `gone` when nothing is captioned and nothing waits to go on. */
export type PlayerState = 'playing' | 'paused' | 'gone';

/** How much a player that is read ahead counts: 0 while it does not play, 1 while it plays muted, 2 while it is heard. */
export type PlayerRank = 0 | 1 | 2;

type Player = Pick<HTMLMediaElement, 'paused' | 'ended' | 'muted'>;

/** Smaller videos are previews. */
const MIN_VIDEO_AREA = 200 * 110;

export const isPlaying = ({ paused, ended }: Pick<Player, 'paused' | 'ended'>) => !paused && !ended;
export const isHeard = (player: Player) => isPlaying(player) && !player.muted;
export const rankOf = (player: Player): PlayerRank => (isHeard(player) ? 2 : isPlaying(player) ? 1 : 0);

/** A muted player has captions too while it is read ahead. */
export const isCaptioned = <P extends Player>(player: P, readAhead: P | undefined) =>
  isHeard(player) || (player === readAhead && isPlaying(player));

/**
 * What the players of a page do. Of those that are not captioned, only the last one that was can be paused by the
 * viewer.
 */
export function playerState<P extends Player>(players: P[], lastCaptioned: P | undefined, readAhead?: P): PlayerState {
  if (players.some((player) => isCaptioned(player, readAhead))) return 'playing';
  return players.some((player) => player === lastCaptioned && player.paused && !player.ended) ? 'paused' : 'gone';
}

/** The largest one in view, without moving covers, which play over and over. */
export function mainVideo(): HTMLVideoElement | undefined {
  let best: HTMLVideoElement | undefined;
  let bestArea = MIN_VIDEO_AREA;
  for (const video of document.querySelectorAll('video')) {
    if (video.loop) continue;
    const { left, right, top, bottom } = video.getBoundingClientRect();
    const width = Math.min(right, innerWidth) - Math.max(left, 0);
    const height = Math.min(bottom, innerHeight) - Math.max(top, 0);
    if (width > 0 && height > 0 && width * height > bestArea) {
      bestArea = width * height;
      best = video;
    }
  }
  return best;
}
