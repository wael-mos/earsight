import { AheadFile } from './ahead-file.ts';
import { AheadPlan, Lead } from './ahead-plan.ts';
import type { ReaderMessage } from './ahead-reader.ts';
import { EARLY_SECONDS } from './delayed-captions.ts';
import type { AheadCommand, EngineEvent, FilePart } from './messages.ts';
import { isHeard, isPlaying, mainVideo, rankOf, type PlayerRank } from './player-state.ts';

type Upcoming = Extract<EngineEvent, { type: 'upcoming' }>;
type Refused = Extract<EngineEvent, { type: 'ahead-refused' }>;
type Player = Pick<HTMLMediaElement, 'paused' | 'ended' | 'muted' | 'currentSrc'>;

/** A caption that comes later than this after its line has been heard is only for a skip back. */
const LATE_SECONDS = 3;
/** Enough for a video and the adverts around it. */
const MAX_STREAMS = 4;

interface Stream {
  plan: AheadPlan;
  /** Set when the player plays a plain file, which is read here as the viewer needs it. */
  file: AheadFile | undefined;
  ended: boolean;
  cues: VTTCue[];
  lead: Lead;
  /** Too little of it is in hand, so it is captioned live. */
  live: boolean;
  /** The engine listens to another player until this one starts again or gets above this rank. */
  refusedRank: PlayerRank | undefined;
}

/**
 * The player to read ahead: the one that is heard, or else a muted one that plays, or else one that may play next. None
 * when only sound that cannot be read ahead is heard. Muted ones count only if the viewer asked for them, as pages also
 * play previews and moving covers.
 */
export function choosePlayer<P extends Player>(
  players: P[],
  isKnown: (stream: string) => boolean,
  isAskedFor: (player: P) => boolean,
  current: P | undefined,
): P | undefined {
  const choose = (from: P[]) => {
    const known = from.filter(({ currentSrc }) => isKnown(currentSrc));
    return known.find((player) => player === current) ?? known[0];
  };
  const heard = players.filter(isHeard);
  if (heard.length > 0) return choose(heard);
  const wanted = players.filter((player) => isAskedFor(player) || (!player.muted && !isPlaying(player)));
  return choose(wanted.filter(isPlaying)) ?? choose(wanted);
}

const isReaderMessage = (data: unknown): data is ReaderMessage =>
  typeof data === 'object' && data !== null && 'earsight' in data;

/** Hands the sound that the player has downloaded to the engine, and shows its captions when the video gets there. */
export class AheadFeeder {
  /** The last one used comes last. */
  private readonly streams = new Map<string, Stream>();
  /** Addresses of plain files that can be read, also when their stream was dropped. */
  private readonly files = new Set<string>();
  private readonly tracks = new WeakMap<HTMLMediaElement, TextTrack>();
  /** Players the viewer wants captioned, also while they are muted. */
  private readonly askedFor = new WeakSet<HTMLMediaElement>();
  /** Whether captions are on in this page. */
  running = false;
  private current: { name: string; stream: Stream; video: HTMLMediaElement } | undefined;
  /** The stream whose sound the engine was given and goes on with. */
  private fed: string | undefined;
  /** What the engine was last told about the current player. */
  private toldRank: PlayerRank = 0;
  private endSent = false;

  constructor(
    private readonly send: (command: AheadCommand) => void,
    /** `seconds` is how long the line will still be heard. */
    private readonly show: (event: Upcoming['event'], seconds: number, line: { at: number; end: number }) => void,
    /** Reads a part of a plain sound file from its address. */
    private readonly readRange: (url: string, start: number, length: number) => Promise<FilePart>,
    /** The player's present sound began before it could be read. */
    private readonly onMissed: () => void,
    /** Another player is read ahead from now on, or another song of the same one. */
    private readonly onEnter: (player: HTMLMediaElement) => void,
  ) {
    window.addEventListener('message', ({ source, data }: MessageEvent<unknown>) => {
      if (source === window && isReaderMessage(data)) this.onSound(data);
    });
    // Media events do not bubble, so this listens on the way down.
    for (const type of ['timeupdate', 'loadedmetadata', 'volumechange'] as const) {
      document.addEventListener(type, () => this.feed(), { capture: true });
    }
    document.addEventListener('seeking', ({ target }) => this.onSeeking(target as HTMLMediaElement), { capture: true });
    document.addEventListener('playing', ({ target }) => this.onPlaying(target as HTMLMediaElement), { capture: true });
    // The engine outlives the page, and would wait for a player that is gone.
    window.addEventListener('pagehide', () => this.leave());
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const video = window === window.top ? mainVideo() : undefined;
    if (video) this.askedFor.add(video);
    this.listen();
    this.feed();
  }

  /** The player that is read ahead. */
  get player(): HTMLMediaElement | undefined {
    return this.current?.stream.refusedRank === undefined ? this.current?.video : undefined;
  }

  private listen(): void {
    document.dispatchEvent(new Event('earsight-listen'));
  }

  stop(): void {
    this.running = false;
    this.fed = undefined;
    this.toldRank = 0;
    this.leave();
    for (const stream of this.streams.values()) {
      stream.plan.reset();
      stream.cues = [];
      stream.live = false;
      stream.refusedRank = undefined;
    }
  }

  onUpcoming({ stream: name, startSeconds, endSeconds, event, improved }: Upcoming): void {
    const stream = this.streams.get(name);
    // While it is captioned live, a line can still be on its way.
    if (!this.running || !stream || stream.live) return;
    const cueStart = Math.max(0, startSeconds - EARLY_SECONDS);
    const showUntilEnd = () => {
      const { video } = this.current ?? {};
      // YouTube plays the next video in the same player, whose jump to 0 can begin the first line of the one before again.
      if (video && video.currentSrc !== name) return;
      const seconds = video ? (endSeconds - video.currentTime) / video.playbackRate : 0;
      this.show(event, seconds, { at: startSeconds, end: endSeconds });
    };
    const video = this.current?.stream === stream ? this.current.video : undefined;
    if (improved) {
      // Only for when the line begins, because words on screen must not change and a line that is over must not come back.
      const known = stream.cues.find(({ startTime, endTime }) => startTime === cueStart && endTime === endSeconds);
      if (known) known.onenter = showUntilEnd;
      // Without a cue, its first version was unusable.
      if (known || (video && video.currentTime >= cueStart)) return;
    } else {
      // Better words can be of an older line, and would set the plan back.
      stream.plan.captioned(endSeconds);
    }
    const isSameLine = (cue: VTTCue) => {
      // The cue of a line in the first moment of the video starts with the video, so there its line is not known better.
      const lineStart = cue.startTime === 0 ? 0 : cue.startTime + EARLY_SECONDS;
      const shared = Math.min(cue.endTime, endSeconds) - Math.max(lineStart, startSeconds);
      return shared > Math.min(cue.endTime - lineStart, endSeconds - startSeconds) / 2;
    };
    const track = video && this.trackOf(video);
    for (const old of stream.cues.filter(isSameLine)) track?.removeCue(old);
    const cue = new VTTCue(cueStart, endSeconds, '');
    cue.onenter = showUntilEnd;
    stream.cues = [...stream.cues.filter((old) => !isSameLine(old)), cue];
    track?.addCue(cue);
    const late = video ? video.currentTime - endSeconds : -1;
    if (late >= 0 && late < LATE_SECONDS) showUntilEnd();
  }

  /** The engine listens to another player instead. `rank` is what it knew about this one, which may be more by now. */
  onRefused({ stream: name, rank }: Refused): void {
    if (!this.current || this.current.stream !== this.streams.get(name)) return;
    this.fed = undefined;
    // They would come between those of the other player, or beside live captions of this one.
    this.dropLines();
    this.current.stream.refusedRank = rank;
    this.feed();
  }

  private onSeeking({ currentSrc, currentTime }: HTMLMediaElement): void {
    this.streams.get(currentSrc)?.lead.startAt(currentTime);
    this.feed();
  }

  private onPlaying(player: HTMLMediaElement): void {
    const stream = this.streams.get(player.currentSrc);
    if (stream) {
      stream.refusedRank = undefined;
      stream.lead.startAt(player.currentTime);
    }
    // The viewer has just clicked or pressed a key.
    if (navigator.userActivation.isActive && player === mainVideo()) this.askedFor.add(player);
    this.feed();
  }

  private onSound(message: ReaderMessage): void {
    if (message.earsight === 'ready') {
      if (this.running) this.listen();
      return;
    }
    if (message.earsight === 'missed') {
      if (this.running) this.onMissed();
      return;
    }
    if (message.earsight === 'file') this.files.add(message.stream);
    else if (message.earsight === 'end') this.use(message.stream).ended = true;
    else this.use(message.stream).plan.add(message.piece);
    this.feed();
  }

  /** Finds or makes a stream, and drops the one that was not used for the longest time if there are too many. */
  private use(name: string): Stream {
    let stream = this.streams.get(name);
    if (!stream) {
      const plan = new AheadPlan();
      const readRange = (start: number, length: number) => this.readRange(name, start, length);
      const file = this.files.has(name) ? new AheadFile(plan, readRange) : undefined;
      stream = { plan, file, ended: false, cues: [], lead: new Lead(), live: false, refusedRank: undefined };
    }
    this.streams.delete(name);
    this.streams.set(name, stream);
    if (this.streams.size > MAX_STREAMS) {
      this.streams.delete([...this.streams.keys()].find((known) => known !== this.current?.name)!);
    }
    return stream;
  }

  private feed(): void {
    if (!this.running) return;
    // Music sites play their sound in an audio element.
    const players = [...document.querySelectorAll<HTMLMediaElement>('video, audio')];
    for (const player of players.filter(isHeard)) this.askedFor.add(player);
    const isKnown = (stream: string) => this.streams.has(stream) || this.files.has(stream);
    const video = choosePlayer(players, isKnown, (player) => this.askedFor.has(player), this.current?.video);
    if (!video) return this.leave();
    const name = video.currentSrc;
    const stream = this.use(name);
    if (this.current?.stream !== stream || this.current.video !== video) this.enter(name, stream, video);
    const rank = rankOf(video);
    if (stream.refusedRank !== undefined && rank <= stream.refusedRank) return;
    stream.refusedRank = undefined;
    if (rank !== this.toldRank) this.tellRank(rank);
    const { plan, file } = stream;
    const { currentTime } = video;
    plan.viewerSeconds = currentTime;
    if (file) this.readOn(name, file);
    if (!plan.has(currentTime)) {
      // After a skip the sound may still be on its way.
      const goesOn = !video.paused && !video.seeking && video.readyState > HTMLMediaElement.HAVE_CURRENT_DATA;
      if (goesOn) this.pause();
      return;
    }
    const isAllHere = stream.ended || file?.isComplete === true;
    const coveredUntil = plan.coveredUntil(currentTime);
    const isThin = stream.lead.isThin(currentTime, coveredUntil, video.duration, isAllHere && coveredUntil >= plan.endSeconds);
    // Live captions would hear nothing of a muted player.
    const live = isThin && !video.muted;
    if (live && !stream.live) {
      this.pause();
      this.dropLines();
    }
    stream.live = live;
    if (live) return;
    let sent = false;
    for (let next = plan.next(currentTime); next; next = plan.next(currentTime)) {
      const { piece, continues, before } = next;
      this.fed = name;
      sent = true;
      this.send({
        target: 'engine',
        type: 'ahead-sound',
        stream: name,
        init: piece.init.toBase64(),
        bytes: piece.bytes.toBase64(),
        startSeconds: piece.startSeconds,
        rank,
        continues,
        ...(!continues && before && { before: { bytes: before.bytes.toBase64(), startSeconds: before.startSeconds } }),
      });
    }
    // The end can become known after the last piece was sent, or before.
    if (isAllHere && plan.isAtEnd && (sent || !this.endSent)) {
      this.endSent = true;
      this.send({ target: 'engine', type: 'ahead-end', stream: name });
    }
  }

  private readOn(name: string, file: AheadFile): void {
    void file.readOn().then(
      (hasRead) => {
        if (hasRead) this.feed();
      },
      (error: unknown) => {
        console.warn('Earsight cannot read this sound file ahead.', error);
        // Its player is then like any other that cannot be read ahead, and is captioned live.
        this.files.delete(name);
        this.streams.delete(name);
        this.feed();
      },
    );
  }

  private tellRank(rank: PlayerRank): void {
    this.toldRank = rank;
    this.send({ target: 'engine', type: 'ahead-player', stream: this.current!.name, rank });
  }

  private pause(): void {
    if (!this.fed) return;
    this.current?.stream.plan.interrupt();
    this.send({ target: 'engine', type: 'ahead-pause', stream: this.fed });
    this.fed = undefined;
  }

  /** Other captions take over, so its lines must not come as well. */
  private dropLines(): void {
    const { stream, video } = this.current!;
    const track = this.trackOf(video);
    for (const cue of stream.cues) track.removeCue(cue);
    stream.cues = [];
    stream.plan.reset();
  }

  private enter(name: string, stream: Stream, video: HTMLMediaElement): void {
    this.leave();
    this.current = { name, stream, video };
    this.endSent = false;
    stream.lead.startAt(video.currentTime);
    const track = this.trackOf(video);
    for (const cue of stream.cues) track.addCue(cue);
    this.onEnter(video);
  }

  private leave(): void {
    if (!this.current) return;
    this.pause();
    if (this.toldRank > 0) this.tellRank(0);
    const { video } = this.current;
    const track = this.trackOf(video);
    for (const cue of [...(track.cues ?? [])]) track.removeCue(cue);
    this.current = undefined;
  }

  /** The browser itself then tells when a caption is due, also after a pause, a skip or a change of speed. */
  private trackOf(video: HTMLMediaElement): TextTrack {
    let track = this.tracks.get(video);
    if (!track) {
      track = video.addTextTrack('metadata', 'Earsight');
      track.mode = 'hidden';
      this.tracks.set(video, track);
    }
    return track;
  }
}
