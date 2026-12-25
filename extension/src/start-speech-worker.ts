import type { SpeechWorkerEvent } from './messages.ts';

/** After an error the worker is of no more use, and would report the same crash for every block of sound. */
export function startSpeechWorker(onEvent: (event: SpeechWorkerEvent) => void): Worker {
  const worker = new Worker('speech-worker.js', { type: 'module' });
  const receive = (event: SpeechWorkerEvent) => {
    if (event.type === 'error') worker.terminate();
    onEvent(event);
  };
  worker.onmessage = ({ data }: MessageEvent<SpeechWorkerEvent>) => receive(data);
  // A script that cannot be loaded gives a plain event without a message.
  worker.onerror = ({ message }) => receive({ type: 'error', message: message || 'its worker could not be loaded' });
  return worker;
}
