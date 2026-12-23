/** A captured tab that keeps playing through the speakers while its audio can be copied elsewhere. */
export class TabCapture {
  private constructor(
    private readonly stream: MediaStream,
    private readonly context: AudioContext,
    private readonly source: MediaStreamAudioSourceNode,
  ) {}

  static async open(streamId: string, onEnded: () => void): Promise<TabCapture> {
    const constraints = {
      audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    } as MediaStreamConstraints;
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    const context = new AudioContext();
    try {
      const source = context.createMediaStreamSource(stream);
      source.connect(context.destination);
      await context.audioWorklet.addModule('capture-worklet.js');
      stream.getAudioTracks()[0]?.addEventListener('ended', onEnded);
      return new TabCapture(stream, context, source);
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
    return port2;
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
