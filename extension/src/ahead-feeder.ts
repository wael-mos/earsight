import { AheadFile } from './ahead-file.ts';
import { AheadPlan } from './ahead-plan.ts';
import type { ReaderMessage } from './ahead-reader.ts';
import { EARLY_SECONDS } from './delayed-captions.ts';
import type { AheadCommand, EngineEvent, FilePart } from './messages.ts';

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
  /** The engine listens to another player until this one starts again. */
  refused: boolean;
}

const isPlaying = ({ paused, ended }: Pick<Player, 'paused' | 'ended'>) => !paused && !ended;

/**
 * The player to read ahead: the one that is heard, or before anything plays, one that may play next. None when only
 * sound that cannot be read ahead is heard.
 */
export function choosePlayer<P extends Player>(
  players: P[],
  isKnown: (stream: string) => boolean,
  current: P | undefined,
): P | undefined {
  const audible = players.filter(({ muted }) => !muted);
  const playing = audible.filter(isPlaying);
  const known = (playing.length > 0 ? playing : audible).filter(({ currentSrc }) => isKnown(currentSrc));
  return known.find((player) => player === current) ?? known[0];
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
  /** Whether captions are on in this page. */
  running = false;
  private current: { name: string; stream: Stream; video: HTMLMediaElement } | undefined;
  /** The stream whose sound the engine was given and goes on with. */
  private fed: string | undefined;
  /** Whether the engine was last told that the current player plays. */
  private toldPlaying = false;
  private endSent = false;

  constructor(
    private readonly send: (command: AheadCommand) => void,
    private readonly show: (event: Upcoming['event'], seconds: number) => void,
    /** Reads a part of a plain sound file from its address. */
    private readonly readRange: (url: string, start: number, length: number) => Promise<FilePart>,
    /** The player's present sound began before it could be read. */
    private readonly onMissed: () => void,
  ) {
    window.addEventListener('message', ({ source, data }: MessageEvent<unknown>) => {
      if (source === window && isReaderMessage(data)) this.onSound(data);
    });
    // Media events do not bubble, so this listens on the way down.
    for (const type of ['timeupdate', 'seeking', 'loadedmetadata'] as const) {
      document.addEventListener(type, () => this.feed(), { capture: true });
    }
    document.addEventListener('playing', ({ target }) => this.onPlaying(target as HTMLMediaElement), { capture: true });
    // The engine outlives the page, and would wait for a player that is gone.
    window.addEventListener('pagehide', () => this.leave());
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.listen();
    this.feed();
  }

  private listen(): void {
    document.dispatchEvent(new Event('earsight-listen'));
  }

  stop(): void {
    this.running = false;
    this.fed = undefined;
    this.toldPlaying = false;
    this.leave();
    for (const stream of this.streams.values()) {
      stream.plan.reset();
      stream.cues = [];
      stream.refused = false;
    }
  }

  onUpcoming({ stream: name, startSeconds, endSeconds, event, improved }: Upcoming): void {
    const stream = this.streams.get(name);
    if (!this.running || !stream) return;
    const cueStart = Math.max(0, startSeconds - EARLY_SECONDS);
    const showUntilEnd = () => {
      const { video } = this.current ?? {};
      this.show(event, video ? (endSeconds - video.currentTime) / video.playbackRate : 0);
    };
    if (improved) {
      // Only for when the line begins, because words on screen must not change and a line that is over must not come back.
      const known = stream.cues.find(({ startTime, endTime }) => startTime === cueStart && endTime === endSeconds);
      if (known) known.onenter = showUntilEnd;
      return;
    }
    stream.plan.captioned(endSeconds);
    const isSameLine = (cue: VTTCue) => {
      const shared = Math.min(cue.endTime, endSeconds) - Math.max(cue.startTime, startSeconds);
      return shared > Math.min(cue.endTime - cue.startTime, endSeconds - startSeconds) / 2;
    };
    const video = this.current?.stream === stream ? this.current.video : undefined;
    const track = video && this.trackOf(video);
    for (const old of stream.cues.filter(isSameLine)) track?.removeCue(old);
    const cue = new VTTCue(cueStart, endSeconds, '');
    cue.onenter = showUntilEnd;
    stream.cues = [...stream.cues.filter((old) => !isSameLine(old)), cue];
    track?.addCue(cue);
    const late = video ? video.currentTime - endSeconds : -1;
    if (late >= 0 && late < LATE_SECONDS) showUntilEnd();
  }

  /** The engine listens to a player in another frame instead. `playing` is what it knew about this one. */
  onRefused({ stream: name, playing }: Refused): void {
    if (!this.current || this.current.stream !== this.streams.get(name)) return;
    const { stream, video } = this.current;
    stream.plan.interrupt();
    this.fed = undefined;
    // It may have started while this was on its way. Then it is the last one that started, and wins.
    stream.refused = playing || !isPlaying(video);
    this.feed();
  }

  private onPlaying({ currentSrc }: HTMLMediaElement): void {
    const stream = this.streams.get(currentSrc);
    if (stream) stream.refused = false;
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
      stream = { plan, file, ended: false, cues: [], refused: false };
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
    const video = choosePlayer(players, (stream) => this.streams.has(stream) || this.files.has(stream), this.current?.video);
    if (!video) return this.leave();
    const name = video.currentSrc;
    const stream = this.use(name);
    if (this.current?.stream !== stream || this.current.video !== video) this.enter(name, stream, video);
    if (stream.refused) return;
    const playing = isPlaying(video);
    if (playing !== this.toldPlaying) this.tellPlaying(playing);
    const { plan, file } = stream;
    const { currentTime } = video;
    plan.viewerSeconds = currentTime;
    if (file) this.readOn(name, file);
    if (!plan.has(currentTime)) {
      // After a skip the sound may still be on its way.
      const isHeard = !video.paused && !video.seeking && video.readyState > HTMLMediaElement.HAVE_CURRENT_DATA;
      if (isHeard) this.pause();
      return;
    }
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
        playing,
        continues,
        ...(!continues && before && { before: { bytes: before.bytes.toBase64(), startSeconds: before.startSeconds } }),
      });
    }
    // The end can become known after the last piece was sent, or before.
    if ((stream.ended || file?.isComplete) && plan.isAtEnd && (sent || !this.endSent)) {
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

  private tellPlaying(playing: boolean): void {
    this.toldPlaying = playing;
    this.send({ target: 'engine', type: 'ahead-playing', stream: this.current!.name, playing });
  }

  private pause(): void {
    if (!this.fed) return;
    this.current?.stream.plan.interrupt();
    this.send({ target: 'engine', type: 'ahead-pause', stream: this.fed });
    this.fed = undefined;
  }

  private enter(name: string, stream: Stream, video: HTMLMediaElement): void {
    this.leave();
    this.current = { name, stream, video };
    this.endSent = false;
    const track = this.trackOf(video);
    for (const cue of stream.cues) track.addCue(cue);
  }

  private leave(): void {
    if (!this.current) return;
    this.pause();
    if (this.toldPlaying) this.tellPlaying(false);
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
