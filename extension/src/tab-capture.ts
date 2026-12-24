import type { SoundDelay } from './delay-line.ts';

/** A captured tab that keeps playing through the speakers while its audio can be copied elsewhere. */
export class TabCapture {
  /** Audio time when copying began, which is where the seconds of captured sound count from. */
  private listenedAt = 0;

  private constructor(
    private readonly stream: MediaStream,
    private readonly context: AudioContext,
    private readonly source: MediaStreamAudioSourceNode,
    private readonly speakers: AudioWorkletNode,
  ) {}

  static async open(streamId: string, onEnded: () => void): Promise<TabCapture> {
    const constraints = {
      audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    } as MediaStreamConstraints;
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    const context = new AudioContext();
    try {
      const source = context.createMediaStreamSource(stream);
      // The tab is heard at once, and through the delay as soon as it is ready, which plays it on time until asked.
      source.connect(context.destination);
      await context.audioWorklet.addModule('capture-worklet.js');
      const speakers = new AudioWorkletNode(context, 'delay', { outputChannelCount: [2] });
      source.connect(speakers).connect(context.destination);
      source.disconnect(context.destination);
      stream.getAudioTracks()[0]?.addEventListener('ended', onEnded);
      return new TabCapture(stream, context, source, speakers);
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
    const worklet = new AudioWorkletNode(this.context, 'capture', { numberOfOutputs: 0 });
    const { port1, port2 } = new MessageChannel();
    worklet.port.postMessage(port1, [port1]);
    this.source.connect(worklet);
    this.listenedAt = this.context.currentTime;
    return port2;
  }

  /** Seconds of captured sound so far. */
  get seconds(): number {
    return this.context.currentTime - this.listenedAt;
  }

  /** Plays the tab late, or on time again, following its protected player. */
  delay(state: SoundDelay): void {
    this.speakers.port.postMessage(state);
  }

  /** Tells, in seconds of captured sound, which moment the speakers are playing. */
  onPlaying(listener: (seconds: number) => void): void {
    this.speakers.port.onmessage = ({ data }: MessageEvent<number>) => listener(data - this.listenedAt);
  }

  close(): Promise<void> {
    return release(this.stream, this.context);
  }
}

/** Stopping the tracks is what gives the tab its own sound back. */
async function release(stream: MediaStream, context: AudioContext): Promise<void> {
  for (const track of stream.getTracks()) track.stop();
  await context.close();
}
