import { AheadFeeder } from './ahead-feeder.ts';
import type { SoundDelay } from './delay-line.ts';
import type { ReaderMessage } from './ahead-reader.ts';
import type { BackgroundCommand, EngineCommand, EngineEvent, FileSound, Message } from './messages.ts';
import { Overlay } from './overlay.ts';
import { loadSettings, onSettingsChanged } from './settings.ts';
import { adapterFor } from './site-adapters.ts';

type Upcoming = Extract<EngineEvent, { type: 'upcoming' }>;

const PROBLEM_VISIBLE_MS = 8_000;

declare global {
  var captionsInjected: boolean | undefined;
}

let overlay: Promise<Overlay> | undefined;
let problemShown = false;

const open = () => (overlay ??= loadSettings().then((settings) => new Overlay(settings, adapterFor(location.hostname))));

async function close(): Promise<void> {
  const closing = overlay;
  overlay = undefined;
  (await closing)?.remove();
}

/** A frame shows only the captions read ahead for its own player. The page around it shows everything else. */
const isFrame = window !== window.top;

let feeder: AheadFeeder | undefined;
/** The file usually comes from another site, which only the extension may read. */
function readFile(url: string, deliver: (message: ReaderMessage) => void): void {
  const port = chrome.runtime.connect({ name: 'ahead-file' });
  port.onMessage.addListener((message: FileSound) => {
    if ('piece' in message) {
      const { init, bytes, startSeconds, endSeconds } = message.piece;
      const piece = { init: Uint8Array.fromBase64(init), bytes: Uint8Array.fromBase64(bytes), startSeconds, endSeconds };
      return deliver({ earsight: 'sound', stream: url, piece });
    }
    port.disconnect();
    if ('end' in message) deliver({ earsight: 'end', stream: url });
    else console.warn('Earsight cannot read this sound file ahead.', message.error);
  });
  port.postMessage({ url });
}

function listen(): void {
  feeder ??= new AheadFeeder(tellEngine, (upcoming, seconds) => void showAhead(upcoming, seconds), readFile);
  feeder.start();
  void followProtectedSound();
}

/** What the engine was last told about protected sound in this session. */
let delayTold: SoundDelay = 'off';
let followingPlayers = false;
/** The viewer chooses it: the sound then starts 9 s after play and after each skip. */
let playLate = false;
const DELAY_FOR: Record<string, SoundDelay> = { playing: 'playing', pause: 'paused', seeking: 'seeking' };

function tellDelay(state: SoundDelay): void {
  if (state !== 'off' && !playLate) return;
  if (state === delayTold && state !== 'seeking') return;
  delayTold = state;
  tellEngine({ target: 'engine', type: 'sound-delay', state });
}

function delayPlayingSound(): void {
  const playing = [...document.querySelectorAll<HTMLMediaElement>('video, audio')].find((media) => !media.paused && !media.muted);
  if (playing?.mediaKeys) tellDelay('playing');
}

/**
 * Sound protected by DRM, as on Spotify, cannot be read ahead. The engine plays it late instead, following the
 * player, and captions come before it is heard. Other sound is played on time.
 */
async function followProtectedSound(): Promise<void> {
  delayTold = 'off';
  playLate = (await loadSettings()).playProtectedLate;
  delayPlayingSound();
  if (followingPlayers) return;
  followingPlayers = true;
  // Media events do not bubble, so this listens on the way down.
  for (const type of Object.keys(DELAY_FOR)) {
    document.addEventListener(
      type,
      ({ target }) => {
        if (!(target instanceof HTMLMediaElement) || target.muted || !feeder) return;
        if (target.mediaKeys) tellDelay(DELAY_FOR[type]!);
        else if (type === 'playing') tellDelay('off');
      },
      { capture: true },
    );
  }
}
/** The page that is captioned may be closing, or the extension may have been updated. */
const tellEngine = (command: EngineCommand) => void chrome.runtime.sendMessage(command).catch(() => undefined);

async function showAhead(event: Upcoming['event'], seconds: number): Promise<void> {
  const view = await open();
  if (event.type === 'caption') view.showCaption(event.caption, seconds);
  else view.showSkipped(event.seconds);
}

async function show(event: EngineEvent): Promise<void> {
  if (event.type === 'upcoming') return feeder?.onUpcoming(event);
  if (event.type === 'stopped') {
    feeder?.stop();
    if (problemShown) setTimeout(() => void close(), PROBLEM_VISIBLE_MS);
    else await close();
    return;
  }
  if (isFrame) return event.type === 'listening' ? listen() : undefined;
  const view = await open();
  problemShown = event.type === 'error';
  switch (event.type) {
    case 'downloading': {
      const percent = Math.floor((event.loadedBytes / event.totalBytes) * 100);
      return view.setStatus(`Downloading the caption model (one time only): ${percent}%`);
    }
    case 'loading':
      return view.setStatus('Preparing captions…');
    case 'listening':
      listen();
      return view.setStatus(undefined);
    case 'preview':
      return view.showPreview(event.preview);
    case 'caption':
      return view.showCaption(event.caption);
    case 'skipped':
      return view.showSkipped(event.seconds);
    case 'error':
      return view.setStatus(event.message);
  }
}

if (!globalThis.captionsInjected) {
  globalThis.captionsInjected = true;
  chrome.runtime.onMessage.addListener((message: Message) => {
    if (message.target === 'overlay') void show(message.event);
  });
  // Another video or an advert may be in another language. Media events do not bubble, so this listens on the way down.
  document.addEventListener(
    'loadedmetadata',
    ({ target }) => {
      if (!overlay || !(target instanceof HTMLMediaElement) || target.muted) return;
      void chrome.runtime.sendMessage({ target: 'background', type: 'redetect' } satisfies BackgroundCommand);
    },
    { capture: true },
  );
  onSettingsChanged((settings) => void overlay?.then((view) => view.applySettings(settings)));
  onSettingsChanged(({ playProtectedLate }) => {
    playLate = playProtectedLate;
    if (!playLate) tellDelay('off');
    else if (feeder) delayPlayingSound();
  });
}
