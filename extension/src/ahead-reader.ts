// Runs among the page's own scripts on YouTube, before them. Notes the sound the player downloads, so that it can be
// captioned before it is heard. The player must never notice, whatever happens here.
import { WebmSound, type SoundPiece } from './webm-sound.ts';

const READABLE = /^audio\/webm\b.*\bopus\b/;
const MAX_KEPT_BYTES = 16 * 1024 * 1024;

export type ReaderMessage = { earsight: 'sound'; stream: string; piece: SoundPiece } | { earsight: 'end'; stream: string };

const urls = new WeakMap<MediaSource, string>();
const sounds = new WeakMap<SourceBuffer, { stream: string; webm: WebmSound }>();

/** Messages from before captions were turned on. The oldest go first when there are too many. */
let kept: ReaderMessage[] | undefined = [];
let keptBytes = 0;
const sizeOf = (message: ReaderMessage) => (message.earsight === 'sound' ? message.piece.bytes.length : 0);

const post = (message: ReaderMessage) => window.postMessage(message, location.origin);

function tell(message: ReaderMessage): void {
  if (!kept) return post(message);
  kept.push(message);
  keptBytes += sizeOf(message);
  while (keptBytes > MAX_KEPT_BYTES) keptBytes -= sizeOf(kept.shift()!);
}

document.addEventListener('earsight-listen', () => {
  for (const message of kept ?? []) post(message);
  kept = undefined;
});

/** Runs after the player's own call, which has then succeeded. */
function note(buffer: SourceBuffer, action: (sound: { stream: string; webm: WebmSound }) => void): void {
  const sound = sounds.get(buffer);
  if (!sound) return;
  try {
    action(sound);
  } catch (error) {
    sounds.delete(buffer);
    console.warn('Earsight cannot read the sound of this video ahead.', error);
  }
}

const { createObjectURL } = URL;
URL.createObjectURL = (object) => {
  const url = createObjectURL.call(URL, object);
  if (object instanceof MediaSource) urls.set(object, url);
  return url;
};

const { addSourceBuffer, endOfStream } = MediaSource.prototype;
MediaSource.prototype.addSourceBuffer = function (type) {
  const buffer = addSourceBuffer.call(this, type);
  const stream = urls.get(this);
  if (stream && READABLE.test(type)) sounds.set(buffer, { stream, webm: new WebmSound() });
  return buffer;
};
MediaSource.prototype.endOfStream = function (...reason) {
  endOfStream.apply(this, reason);
  const stream = urls.get(this);
  if (stream) tell({ earsight: 'end', stream });
};

const { appendBuffer, abort, changeType } = SourceBuffer.prototype;
SourceBuffer.prototype.appendBuffer = function (data) {
  appendBuffer.call(this, data);
  note(this, ({ stream, webm }) => {
    const bytes = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    const { timestampOffset } = this;
    for (const piece of webm.push(bytes)) {
      const startSeconds = piece.startSeconds + timestampOffset;
      const endSeconds = piece.endSeconds + timestampOffset;
      tell({ earsight: 'sound', stream, piece: { ...piece, startSeconds, endSeconds } });
    }
  });
};
SourceBuffer.prototype.abort = function () {
  abort.call(this);
  note(this, ({ webm }) => webm.abort());
};
SourceBuffer.prototype.changeType = function (type) {
  changeType.call(this, type);
  if (!READABLE.test(type)) sounds.delete(this);
};
