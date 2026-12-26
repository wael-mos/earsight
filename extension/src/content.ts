import { AheadFeeder } from './ahead-feeder.ts';
import type { SoundDelay } from './delay-line.ts';
import { HeadStart } from './head-start.ts';
import { epochNow, type BackgroundCommand, type EngineCommand, type EngineEvent, type FilePart, type FileReply, type Message } from './messages.ts';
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
let problemTimer: ReturnType<typeof setTimeout> | undefined;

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
async function readRange(url: string, start: number, length: number): Promise<FilePart> {
  const command: BackgroundCommand = { target: 'background', type: 'read-file', url, start, length };
  const reply = await chrome.runtime.sendMessage<BackgroundCommand, FileReply>(command);
  if (!reply.ok) throw new Error(reply.message);
  return reply.part;
}

/** Players whose present song has not led to a new language search yet. */
const newSongs = new WeakSet<HTMLMediaElement>();

/** Another video or an advert may be in another language. While it is muted, the one heard before still counts. */
function searchLanguage(player: HTMLMediaElement): void {
  if (!feeder?.running || player.muted || !newSongs.delete(player)) return;
  void chrome.runtime.sendMessage({ target: 'background', type: 'redetect' } satisfies BackgroundCommand);
}

function listen(): void {
  feeder ??= new AheadFeeder(
    tellEngine,
    (upcoming, seconds) => void showAhead(upcoming, seconds),
    readRange,
    () => void showHint('Reload this page to get captions before the words are heard.'),
  );
  feeder.start();
  // In a frame that loads after Start, the song may have loaded before this script came.
  for (const player of document.querySelectorAll<HTMLMediaElement>('video, audio')) {
    if (player.readyState >= player.HAVE_METADATA) newSongs.add(player);
    searchLanguage(player);
  }
  void followProtectedSound();
}

const showHint = async (text: string) => (await open()).showHint(text);

/** What the engine was last told about protected music in this session. */
let delayTold: { state: SoundDelay; fast: boolean } = { state: 'off', fast: false };
let followingPlayers = false;
/** The viewer can turn it off. */
let playLate = false;
const headStart = new HeadStart();
/** Another song after the end of one is no skip. */
let hasEnded = false;

function tellDelay(state: SoundDelay, fast = false): void {
  if (state === delayTold.state && fast === delayTold.fast && state !== 'seeking') return;
  if (state === 'playing' && delayTold.state === 'off') {
    void showHint(
      fast
        ? 'This music is protected, so its first lines are captioned live. After about 15 s they come before they are sung.'
        : 'This music is protected, so its sound starts after 9 s and the captions come first. The popup can turn this off.',
    );
  }
  delayTold = { state, fast };
  tellEngine({ target: 'engine', type: 'sound-delay', state, fast, at: epochNow() });
}

/** The player gets its own speed back first, whatever becomes of the message. */
function playOnTime(): void {
  headStart.reset();
  tellDelay('off');
}

/** Music protected by DRM, as Spotify's. A picture would run ahead of its late sound, so video stays on time. */
const isProtectedMusic = (media: HTMLMediaElement) =>
  // Undefined on pages without HTTPS, where the browser has no DRM.
  Boolean(media.mediaKeys) && !(media instanceof HTMLVideoElement && media.videoWidth > 0);

const PLAYER_EVENTS = ['playing', 'timeupdate', 'pause', 'ended', 'seeking', 'emptied'] as const;

function followMusic(player: HTMLMediaElement, type: (typeof PLAYER_EVENTS)[number]): void {
  switch (type) {
    case 'playing':
      hasEnded = false;
      headStart.run(player);
      return tellDelay('playing', headStart.isFast(player));
    case 'timeupdate':
      if (player.paused || delayTold.state === 'off') return;
      // Goes on after the player was muted for a while, too.
      if (!headStart.isDone(player)) headStart.run(player);
      return tellDelay('playing', headStart.isFast(player));
    case 'pause':
      headStart.stop();
      // At the end of a song, what the player is ahead by is still to be heard.
      if (delayTold.state !== 'off') tellDelay(player.ended ? 'playing' : 'paused');
      return;
    case 'ended':
      hasEnded = true;
      return;
    case 'seeking':
    case 'emptied':
      if (delayTold.state === 'off' || (type === 'emptied' && hasEnded)) return;
      headStart.reset();
      if (!player.paused) headStart.run(player);
      tellDelay('seeking', headStart.isFast(player));
      if (player.paused) tellDelay('paused');
  }
}

function delayPlayingSound(): void {
  const playing = [...document.querySelectorAll<HTMLMediaElement>('video, audio')].find((media) => !media.paused && !media.muted);
  if (playLate && playing && isProtectedMusic(playing)) followMusic(playing, 'playing');
}

/**
 * Music protected by DRM, as on Spotify, cannot be read ahead. Its player runs fast instead until it is ahead of what
 * the engine plays, and captions come before their sound is heard. Other sound is played on time.
 */
async function followProtectedSound(): Promise<void> {
  delayTold = { state: 'off', fast: false };
  playLate = (await loadSettings()).playProtectedLate;
  delayPlayingSound();
  if (followingPlayers) return;
  followingPlayers = true;
  // Media events do not bubble, so this listens on the way down.
  for (const type of PLAYER_EVENTS) {
    document.addEventListener(
      type,
      ({ target }) => {
        // The extension was updated or removed, and with it the engine that plays the sound at normal speed.
        if (!chrome.runtime?.id) return headStart.reset();
        if (!(target instanceof HTMLMediaElement) || !feeder?.running || !playLate) return;
        if (target.muted) {
          if (!headStart.isFast(target)) return;
          headStart.stop();
          tellDelay('playing');
        } else if (isProtectedMusic(target)) followMusic(target, type);
        else if (type === 'playing') playOnTime();
      },
      { capture: true },
    );
  }
  // The engine outlives the page, and would go on delaying the sound of the next one.
  window.addEventListener('pagehide', playOnTime);
  window.addEventListener('pageshow', ({ persisted }) => {
    if (persisted && feeder?.running) delayPlayingSound();
  });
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
  if (event.type === 'ahead-refused') return feeder?.onRefused(event);
  if (event.type === 'stopped') {
    feeder?.stop();
    headStart.reset();
    if (problemShown) problemTimer = setTimeout(() => void close(), PROBLEM_VISIBLE_MS);
    else await close();
    return;
  }
  if (isFrame) return event.type === 'listening' ? listen() : undefined;
  // Captions may have been started again while the problem was still shown.
  clearTimeout(problemTimer);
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
  // Media events do not bubble, so this listens on the way down.
  for (const type of ['loadedmetadata', 'volumechange'] as const) {
    document.addEventListener(
      type,
      ({ target }) => {
        if (!(target instanceof HTMLMediaElement)) return;
        if (type === 'loadedmetadata') newSongs.add(target);
        searchLanguage(target);
      },
      { capture: true },
    );
  }
  onSettingsChanged((settings) => void overlay?.then((view) => view.applySettings(settings)));
  onSettingsChanged(({ playProtectedLate }) => {
    playLate = playProtectedLate;
    if (!playLate) playOnTime();
    else if (feeder?.running) delayPlayingSound();
  });
}
