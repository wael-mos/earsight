import type { SoundCommand, SoundReport } from './capture-worklet.ts';
import type { SoundDelay } from './delay-line.ts';
import { epochNow } from './messages.ts';

/**
 * From a change of the page's player to its sound coming out of the capture: 95 to 112 ms in 8 changes of speed, 103 ms
 * on average (2026-12-25). What is off by a few milliseconds is played at the wrong pitch for as long.
 */
const CAPTURE_SECONDS = 0.103;
/** The audio clock is read in steps of about 10 ms, so it is compared with the wall clock several times. */
const CLOCK_READINGS = 21;

/** A captured tab that keeps playing through the speakers while its audio can be copied elsewhere. */
export class TabCapture {
  /** Seconds of captured sound that were copied, at normal speed. */
  seconds = 0;
  /** How far the wall clock is ahead of the audio clock, in seconds, read lately. */
  private clocks: number[] = [];
  private playing: (seconds: number) => void = () => undefined;

  private constructor(
    private readonly stream: MediaStream,
    private readonly context: AudioContext,
    private readonly speakers: AudioWorkletNode,
  ) {
    speakers.port.onmessage = ({ data: { playing, heard } }: MessageEvent<SoundReport>) => {
      this.seconds = heard;
      this.clocks = [...this.clocks, this.readClocks()].slice(-CLOCK_READINGS);
      if (playing !== undefined) this.playing(playing);
    };
  }

  static async open(streamId: string, onEnded: () => void): Promise<TabCapture> {
    const constraints = {
      audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    } as MediaStreamConstraints;
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    const context = new AudioContext();
    try {
      const source = context.createMediaStreamSource(stream);
      // The tab is heard at once, and through the worklet as soon as it is ready, which plays it on time until asked.
      source.connect(context.destination);
      await context.audioWorklet.addModule('capture-worklet.js');
      const speakers = new AudioWorkletNode(context, 'tab-sound', { outputChannelCount: [2] });
      source.connect(speakers).connect(context.destination);
      source.disconnect(context.destination);
      stream.getAudioTracks()[0]?.addEventListener('ended', onEnded);
      return new TabCapture(stream, context, speakers);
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

  /** Tells, in seconds of copied sound, which moment the speakers are playing. */
  onPlaying(listener: (seconds: number) => void): void {
    this.playing = listener;
  }

  close(): Promise<void> {
    return release(this.stream, this.context);
  }

  private readClocks(): number {
    return epochNow() / 1000 - this.context.currentTime;
  }
}

/** Stopping the tracks is what gives the tab its own sound back. */
async function release(stream: MediaStream, context: AudioContext): Promise<void> {
  for (const track of stream.getTracks()) track.stop();
  await context.close();
}
