import { AheadPlan } from './ahead-plan.ts';
import type { ReaderMessage } from './ahead-reader.ts';
import type { AheadCommand, EngineEvent } from './messages.ts';

type Upcoming = Extract<EngineEvent, { type: 'upcoming' }>;

/** Lines appear a moment early, so that there is time to read them before singing. */
const EARLY_SECONDS = 0.5;
/** A caption that comes later than this after its line has been heard is only for a skip back. */
const LATE_SECONDS = 3;
/** Enough for a video and the adverts around it. */
const MAX_STREAMS = 4;

interface Stream {
  plan: AheadPlan;
  ended: boolean;
  cues: VTTCue[];
}

const isReaderMessage = (data: unknown): data is ReaderMessage =>
  typeof data === 'object' && data !== null && 'earsight' in data;

/** Hands the sound that the player has downloaded to the engine, and shows its captions when the video gets there. */
export class AheadFeeder {
  private readonly streams = new Map<string, Stream>();
  private readonly tracks = new WeakMap<HTMLMediaElement, TextTrack>();
  private running = false;
  private current: { stream: Stream; video: HTMLMediaElement } | undefined;
  private feeding = false;
  private endSent = false;
  private readonly files = new Set<string>();

  constructor(
    private readonly send: (command: AheadCommand) => void,
    private readonly show: (event: Upcoming['event'], seconds: number) => void,
    /** Reads a plain sound file from its address and hands over its sound as the page would. */
    private readonly readFile: (url: string, deliver: (message: ReaderMessage) => void) => void,
  ) {
    window.addEventListener('message', ({ source, data }: MessageEvent<unknown>) => {
      if (source === window && isReaderMessage(data)) this.onSound(data);
    });
    // Media events do not bubble, so this listens on the way down.
    for (const type of ['timeupdate', 'seeking', 'loadedmetadata'] as const) {
      document.addEventListener(type, () => this.feed(), { capture: true });
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    document.dispatchEvent(new Event('earsight-listen'));
    this.feed();
  }

  stop(): void {
    this.running = false;
    this.feeding = false;
    this.leave();
    for (const stream of this.streams.values()) {
      stream.plan.reset();
      stream.cues = [];
    }
  }

  onUpcoming({ stream: name, startSeconds, endSeconds, event }: Upcoming): void {
    const stream = this.streams.get(name);
    if (!this.running || !stream) return;
    stream.plan.captioned(endSeconds);
    const isSameLine = (cue: VTTCue) => {
      const shared = Math.min(cue.endTime, endSeconds) - Math.max(cue.startTime, startSeconds);
      return shared > Math.min(cue.endTime - cue.startTime, endSeconds - startSeconds) / 2;
    };
    const video = this.current?.stream === stream ? this.current.video : undefined;
    const track = video && this.trackOf(video);
    for (const old of stream.cues.filter(isSameLine)) track?.removeCue(old);
    const cue = new VTTCue(Math.max(0, startSeconds - EARLY_SECONDS), endSeconds, '');
    const showUntilEnd = () => {
      const { video } = this.current ?? {};
      this.show(event, video ? (endSeconds - video.currentTime) / video.playbackRate : 0);
    };
    cue.onenter = showUntilEnd;
    stream.cues = [...stream.cues.filter((old) => !isSameLine(old)), cue];
    track?.addCue(cue);
    const late = video ? video.currentTime - endSeconds : -1;
    if (late >= 0 && late < LATE_SECONDS) showUntilEnd();
  }

  private onSound(message: ReaderMessage): void {
    if (message.earsight === 'file') {
      if (!this.files.has(message.stream)) {
        this.files.add(message.stream);
        this.readFile(message.stream, (sound) => this.onSound(sound));
      }
      return;
    }
    let stream = this.streams.get(message.stream);
    if (!stream) {
      stream = { plan: new AheadPlan(), ended: false, cues: [] };
      this.streams.set(message.stream, stream);
      if (this.streams.size > MAX_STREAMS) this.streams.delete(this.streams.keys().next().value!);
    }
    if (message.earsight === 'end') stream.ended = true;
    else stream.plan.add(message.piece);
    this.feed();
  }

  private feed(): void {
    if (!this.running) return;
    // Music sites play their sound in an audio element.
    const video = [...document.querySelectorAll<HTMLMediaElement>('video, audio')].find(
      ({ muted, currentSrc }) => !muted && this.streams.has(currentSrc),
    );
    if (!video) {
      this.leave();
      return this.pause();
    }
    const name = video.currentSrc;
    const stream = this.streams.get(name)!;
    if (this.current?.stream !== stream) this.enter(stream, video);
    const { plan } = stream;
    const { currentTime } = video;
    if (!plan.has(currentTime)) {
      // After a skip the sound may still be on its way.
      const isHeard = !video.paused && !video.seeking && video.readyState > HTMLMediaElement.HAVE_CURRENT_DATA;
      if (isHeard) this.pause();
      return;
    }
    let sent = false;
    for (let next = plan.next(currentTime); next; next = plan.next(currentTime)) {
      const { piece, continues, before } = next;
      this.feeding = true;
      sent = true;
      this.send({
        target: 'engine',
        type: 'ahead-sound',
        stream: name,
        init: piece.init.toBase64(),
        bytes: piece.bytes.toBase64(),
        startSeconds: piece.startSeconds,
        continues,
        ...(!continues && before && { before: { bytes: before.bytes.toBase64(), startSeconds: before.startSeconds } }),
      });
    }
    // The end can become known after the last piece was sent, or before.
    if (stream.ended && plan.isAtEnd && (sent || !this.endSent)) {
      this.endSent = true;
      this.send({ target: 'engine', type: 'ahead-end' });
    }
  }

  private pause(): void {
    if (!this.feeding) return;
    this.feeding = false;
    this.current?.stream.plan.interrupt();
    this.send({ target: 'engine', type: 'ahead-pause' });
  }

  private enter(stream: Stream, video: HTMLMediaElement): void {
    this.leave();
    this.current = { stream, video };
    this.endSent = false;
    const track = this.trackOf(video);
    for (const cue of stream.cues) track.addCue(cue);
  }

  private leave(): void {
    if (!this.current) return;
    const { stream, video } = this.current;
    stream.plan.interrupt();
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
