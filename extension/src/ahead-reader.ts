// Runs among the page's own scripts. Notes the sound the player downloads, so that it can be captioned before it is
// heard. The player must never notice, whatever happens here. On YouTube and on sites the user allowed it runs before
// the page's scripts. Into any other page it comes when captions start, and reads what the player loads from then on.
import { Mp3Sound } from './mp3-sound.ts';
import { Mp4Sound } from './mp4-sound.ts';
import { WebmSound, type SoundPiece } from './webm-sound.ts';

const MAX_KEPT_BYTES = 16 * 1024 * 1024;

interface Parser {
  push(bytes: Uint8Array): SoundPiece[];
  abort(): void;
}

/** Sound alone in its buffer, in a format that can be cut into pieces. A buffer with the picture too is left alone. */
function parserFor(type: string): Parser | undefined {
  if (/^audio\/webm\b.*\bopus\b/.test(type)) return new WebmSound();
  if (/^audio\/mp4\b.*\bmp4a\b/.test(type)) return new Mp4Sound();
  if (/^audio\/(mpeg|mp3)\b/.test(type)) return new Mp3Sound();
  return undefined;
}

export type ReaderMessage =
  | { earsight: 'sound'; stream: string; piece: SoundPiece }
  | { earsight: 'end'; stream: string }
  /** A plain file the player plays, which the extension reads itself, from the same address. */
  | { earsight: 'file'; stream: string }
  /** The reader has come, perhaps after captions started, and has to be told if they are on. */
  | { earsight: 'ready' }
  /** The player goes on with sound whose beginning was loaded before the reader came. */
  | { earsight: 'missed' };

/** How the service worker knows that the reader is already in a frame. */
Object.assign(window, { [Symbol.for('earsight')]: true });

const urls = new WeakMap<MediaSource, string>();
const sounds = new WeakMap<SourceBuffer, { stream: string; parser: Parser }>();
const buffers = new WeakSet<SourceBuffer>();
let hasMissed = false;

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
function note(buffer: SourceBuffer, action: (sound: { stream: string; parser: Parser }) => void): void {
  const sound = sounds.get(buffer);
  if (!sound) return;
  try {
    action(sound);
  } catch (error) {
    sounds.delete(buffer);
    console.warn('Earsight cannot read the sound of this video ahead.', error);
  }
}

const streamUrls = new Set<string>();
const fileUrls = new Set<string>();

/** Just after a player got a new `src`, its `currentSrc` is still the one before. */
const addressOf = (media: HTMLMediaElement) => media.src || media.currentSrc;

/** Bandcamp and Audiomack play plain files, which are read from the same address by the extension. */
function noteFile(media: HTMLMediaElement): void {
  const url = addressOf(media);
  if (!/^https?:/.test(url) || fileUrls.has(url)) return;
  fileUrls.add(url);
  tell({ earsight: 'file', stream: url });
}

const { createObjectURL } = URL;
URL.createObjectURL = (object) => {
  const url = createObjectURL.call(URL, object);
  if (object instanceof MediaSource) {
    urls.set(object, url);
    streamUrls.add(url);
  }
  return url;
};

let holder: HTMLElement | undefined;

/**
 * Some players, SoundCloud's among them, play from an element that is not on the page, where captions could not find
 * it. It is kept in a hidden holder instead, which changes nothing that is seen or heard.
 */
function keepOnPage(media: HTMLMediaElement): void {
  if (media.isConnected || !(streamUrls.has(media.src) || fileUrls.has(addressOf(media)))) return;
  if (!holder?.isConnected) {
    holder = document.createElement('earsight-media');
    holder.hidden = true;
    document.documentElement.append(holder);
  }
  holder.append(media);
}

/**
 * Some sites make a new player for each track, and the old ones would be kept for as long as the page is open. One that
 * is used again is put back when it plays.
 */
function releaseOthers(media: HTMLMediaElement): void {
  for (const other of holder?.querySelectorAll<HTMLMediaElement>('video, audio') ?? []) {
    if (other !== media && (other.paused || other.ended)) other.remove();
  }
}

function follow(media: HTMLMediaElement, starts = false): void {
  try {
    noteFile(media);
    keepOnPage(media);
    // A silent moving picture does not take the place of a song.
    if (starts && !media.muted) releaseOthers(media);
  } catch (error) {
    console.warn('Earsight cannot follow this player.', error);
  }
}

// The sound is often downloaded before it plays, so the element is kept as soon as it gets its stream.
const source = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src')!;
Object.defineProperty(HTMLMediaElement.prototype, 'src', {
  ...source,
  set(this: HTMLMediaElement, value: string) {
    source.set!.call(this, value);
    follow(this);
  },
});
const { play } = HTMLMediaElement.prototype;
HTMLMediaElement.prototype.play = function () {
  const playing = play.call(this);
  follow(this, true);
  return playing;
};

/** What the page set for players that run fast for a moment. It keeps reading that, and gets it back afterwards. */
const pageRates = new WeakMap<HTMLMediaElement, { rate: number; preservesPitch: boolean }>();
const playbackRate = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'playbackRate')!;
Object.defineProperty(HTMLMediaElement.prototype, 'playbackRate', {
  ...playbackRate,
  get(this: HTMLMediaElement) {
    return pageRates.get(this)?.rate ?? playbackRate.get!.call(this);
  },
  set(this: HTMLMediaElement, rate: number) {
    const page = pageRates.get(this);
    if (page) page.rate = rate;
    else playbackRate.set!.call(this, rate);
  },
});
document.addEventListener(
  'earsight-rate',
  ({ target, detail }: CustomEventInit<number> & Event) => {
    if (!(target instanceof HTMLMediaElement)) return;
    const page = pageRates.get(target);
    if (detail) {
      pageRates.set(target, page ?? { rate: target.playbackRate, preservesPitch: target.preservesPitch });
      // The engine brings the speed back to normal, and with it the pitch.
      target.preservesPitch = false;
      playbackRate.set!.call(target, detail);
    } else if (page) {
      pageRates.delete(target);
      playbackRate.set!.call(target, page.rate);
      target.preservesPitch = page.preservesPitch;
    }
  },
  { capture: true },
);

const { addSourceBuffer, endOfStream } = MediaSource.prototype;
MediaSource.prototype.addSourceBuffer = function (type) {
  const buffer = addSourceBuffer.call(this, type);
  buffers.add(buffer);
  const stream = urls.get(this);
  const parser = parserFor(type);
  if (stream && parser) sounds.set(buffer, { stream, parser });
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
  if (!hasMissed && !buffers.has(this)) {
    hasMissed = true;
    tell({ earsight: 'missed' });
  }
  note(this, ({ stream, parser }) => {
    const bytes = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    const { timestampOffset } = this;
    for (const piece of parser.push(bytes)) {
      const startSeconds = piece.startSeconds + timestampOffset;
      const endSeconds = piece.endSeconds + timestampOffset;
      tell({ earsight: 'sound', stream, piece: { ...piece, startSeconds, endSeconds } });
    }
  });
};
SourceBuffer.prototype.abort = function () {
  abort.call(this);
  note(this, ({ parser }) => parser.abort());
};
SourceBuffer.prototype.changeType = function (type) {
  changeType.call(this, type);
  const sound = sounds.get(this);
  const parser = parserFor(type);
  if (sound && parser) sounds.set(this, { stream: sound.stream, parser });
  else sounds.delete(this);
};

for (const media of document.querySelectorAll<HTMLMediaElement>('video, audio')) follow(media);
post({ earsight: 'ready' });
