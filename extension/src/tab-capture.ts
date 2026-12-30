import type { SoundCommand, SoundReport } from './capture-worklet.ts';
import type { SoundDelay } from './delay-line.ts';
import type { EngineState } from './engine-state.ts';
import { epochNow } from './messages.ts';

/**
 * From a change of the page's player to its sound coming out of the capture: 95 to 112 ms in 8 changes of speed, 103 ms
 * on average (2026-12-25). What is off by a few milliseconds is played at the wrong pitch for as long.
 */
const CAPTURE_SECONDS = 0.103;
/** The audio clock is read in steps of about 10 ms, so it is compared with the wall clock several times. */
const CLOCK_READINGS = 21;

/**
 * Whether to mute a tab in the browser (true), to unmute it (false) or to leave it alone. Capture hears a muted tab, and
 * a tab that stays muted is not heard before capture begins or after it ends. `phase` is `stopped` for a tab that is not
 * captioned. `mutedBy` is undefined for a tab that is not muted, and `other` for the viewer or another extension.
 */
export function tabMute({
  silent,
  phase,
  mutedBy,
}: {
  silent: boolean;
  phase: EngineState['phase'];
  mutedBy: 'earsight' | 'other' | undefined;
}): boolean | undefined {
  if (silent) return phase !== 'stopped' && mutedBy === undefined ? true : undefined;
  return mutedBy === 'earsight' ? false : undefined;
}

/** A captured tab that keeps playing through the speakers, unless the viewer wants silence, while its audio can be copied elsewhere. */
export class TabCapture {
  /** Seconds of captured sound that were copied, at normal speed. */
  seconds = 0;
  /** When that was read, in epoch milliseconds. */
  private readAt = epochNow();
  /** How far the wall clock is ahead of the audio clock, in seconds, read lately. */
  private clocks: number[] = [];
  private playing: (seconds: number) => void = () => undefined;

  private constructor(
    private readonly stream: MediaStream,
    private readonly context: AudioContext,
    private readonly speakers: AudioWorkletNode,
    private readonly volume: GainNode,
  ) {
    speakers.port.onmessage = ({ data: { playing, heard } }: MessageEvent<SoundReport>) => {
      this.seconds = heard;
      this.readAt = epochNow();
      this.clocks = [...this.clocks, this.readClocks()].slice(-CLOCK_READINGS);
      if (playing !== undefined) this.playing(playing);
    };
  }

  static async open(streamId: string, silent: boolean, onEnded: () => void): Promise<TabCapture> {
    const constraints = {
      audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    } as MediaStreamConstraints;
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    const context = new AudioContext();
    try {
      const source = context.createMediaStreamSource(stream);
      const volume = new GainNode(context, { gain: gainOf(silent) });
      volume.connect(context.destination);
      // The tab is heard at once, and through the worklet as soon as it is ready, which plays it on time until asked.
      source.connect(volume);
      await context.audioWorklet.addModule('capture-worklet.js');
      const speakers = new AudioWorkletNode(context, 'tab-sound', { outputChannelCount: [2] });
      source.connect(speakers).connect(volume);
      source.disconnect(volume);
      stream.getAudioTracks()[0]?.addEventListener('ended', onEnded);
      return new TabCapture(stream, context, speakers, volume);
    } catch (error) {
      await release(stream, context);
      throw error;
    }
  }

  get sampleRate(): number {
    return this.context.sampleRate;
  }

  /** Starts copying audio and returns the port it arrives on. */
  listen(): MessagePort {
    const { port1, port2 } = new MessageChannel();
    this.speakers.port.postMessage({ listener: port1 } satisfies SoundCommand, [port1]);
    return port2;
  }

  /** Plays the tab behind its protected player, or on time again. `at` is when the player changed, in epoch milliseconds. */
  delay(state: SoundDelay, fast: boolean, at: number): void {
    const clocks = [...this.clocks].sort((a, b) => a - b);
    const from = at / 1000 - (clocks[clocks.length >> 1] ?? this.readClocks()) + CAPTURE_SECONDS;
    this.speakers.port.postMessage({ delay: { state, fast, from } } satisfies SoundCommand);
  }

  /** When the page's player played this second of the copied sound, in epoch milliseconds. Only for a tab that is played on time. */
  playedAt(seconds: number): number {
    return this.readAt - (this.seconds - seconds + CAPTURE_SECONDS) * 1000;
  }

  /** Tells, in seconds of copied sound, which moment the speakers are playing. */
  onPlaying(listener: (seconds: number) => void): void {
    this.playing = listener;
  }

  /** The copy is taken before, so captions go on. */
  silence(on: boolean): void {
    this.volume.gain.value = gainOf(on);
  }

  close(): Promise<void> {
    return release(this.stream, this.context);
  }

  private readClocks(): number {
    return epochNow() / 1000 - this.context.currentTime;
  }
}

const gainOf = (silent: boolean) => (silent ? 0 : 1);

/** Stopping the tracks is what gives the tab its own sound back. */
async function release(stream: MediaStream, context: AudioContext): Promise<void> {
  for (const track of stream.getTracks()) track.stop();
  await context.close();
}
