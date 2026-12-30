import { AheadFeeder } from './ahead-feeder.ts';
import type { SoundDelay } from './delay-line.ts';
import { HeadStart } from './head-start.ts';
import {
  epochNow,
  type BackgroundCommand,
  type EngineCommand,
  type EngineEvent,
  type FilePart,
  type FileReply,
  type FrameReport,
  type Message,
} from './messages.ts';
import { Overlay } from './overlay.ts';
import { isCaptioned, isHeard, isPlaying, mainVideo, playerState, type PlayerState } from './player-state.ts';
import { loadSettings, onSettingsChanged } from './settings.ts';
import { adapterFor } from './site-adapters.ts';
import { lineOf, PlayerLog, Transcript, type Line, type SaidLine } from './transcript.ts';

type Upcoming = Extract<EngineEvent, { type: 'upcoming' }>;

const PROBLEM_VISIBLE_MS = 8_000;
/** Reading ahead has begun by then, if it can. */
const MUTED_HINT_AFTER_MS = 3_000;
/** A frame only learns from captions that something else is captioned, and advertisements often play muted in frames. */
const MUTED_HINT_IN_FRAME_AFTER_MS = 10_000;
const TITLE_SETTLES_MS = 3_000;

declare global {
  var captionsInjected: boolean | undefined;
}

/** A frame shows only the captions read ahead for its own player. The page around it shows everything else, and lists all lines. */
const isFrame = window !== window.top;
/** What was said since the page was loaded, also before and after a stop. */
const transcript = isFrame ? undefined : new Transcript();
const adapter = adapterFor(location.hostname);

let overlay: Promise<Overlay> | undefined;
/** The same one, as soon as it exists. */
let view: Overlay | undefined;
let problemShown = false;
let problemTimer: ReturnType<typeof setTimeout> | undefined;

const getOverlay = () =>
  (overlay ??= loadSettings().then((settings) => {
    view = new Overlay(settings, adapter, transcript);
    view.hold(isPaused());
    if (present) view.showVideo(present.video, present.player);
    return view;
  }));

/** The overlay for captions, which may only have been there for reading. */
async function open(): Promise<Overlay> {
  const opened = await getOverlay();
  opened.resume();
  return opened;
}

function forgetOverlay(): void {
  overlay = undefined;
  view = undefined;
}

async function close(): Promise<void> {
  // The viewer goes on reading what was said.
  if (view?.isPanelOpen) return view.rest(forgetOverlay);
  const closing = overlay;
  forgetOverlay();
  (await closing)?.remove();
}

/** Opens the list of what was said, also while captions are off. */
async function readLines(): Promise<void> {
  const captionsAreOff = overlay === undefined;
  const opened = await getOverlay();
  if (captionsAreOff) opened.rest(forgetOverlay);
  opened.openPanel();
}

/** Its own players have this number. Those in the frames of a page have the number of their frame. */
const OWN_PLAYERS = 0;
const playerStates = new Map<number, PlayerState>();
let lastCaptioned: HTMLMediaElement | undefined;
let toldState: PlayerState | undefined;

const isAnyPlayer = (state: PlayerState) => [...playerStates.values()].includes(state);
const isPaused = () => isAnyPlayer('paused') && !isAnyPlayer('playing');

function notePlayers(frameId: number, state: PlayerState): void {
  playerStates.set(frameId, state);
  void overlay?.then((view) => view.hold(isPaused()));
}

function tellPlayers(state: PlayerState): void {
  if (!feeder?.running || state === toldState) return;
  toldState = state;
  notePlayers(OWN_PLAYERS, state);
  if (isFrame) tellPageAround({ type: 'players', state });
}

function tellPageAround(report: FrameReport): void {
  void chrome.runtime.sendMessage({ target: 'background', ...report } satisfies BackgroundCommand).catch(() => undefined);
}

/** The numbers of the players, because two of them can play the same address. */
const playerNumbers = new WeakMap<HTMLMediaElement, number>();
let playerCount = 0;

/** The title of each video, by its key. */
const titles = new Map<string, string>();
let pageTitle = { text: document.title, since: 0 };

/** Pages change their title shortly before or after their player gets the next video, so a new one has to stay first. */
function titleOf(key: string): string {
  const now = epochNow();
  if (document.title !== pageTitle.text) pageTitle = { text: document.title, since: now };
  if (!titles.has(key) || now - pageTitle.since >= TITLE_SETTLES_MS) titles.set(key, pageTitle.text);
  return titles.get(key)!;
}

/** What tells the video in this player from others, and its title. */
function videoIn(player: HTMLMediaElement): { key: string; title: string } {
  // YouTube is the only site with an adapter. It plays all its videos, and the adverts in them, in one player.
  if (adapter) {
    const address = new URL(location.href);
    const key = address.searchParams.get('v') ?? address.pathname;
    return player.closest('.ad-showing') ? { key: `${key} advert`, title: 'Advert' } : { key, title: titleOf(key) };
  }
  if (!playerNumbers.has(player)) playerNumbers.set(player, playerCount++);
  const key = `${playerNumbers.get(player)} ${player.currentSrc}`;
  return { key, title: titleOf(key) };
}

/** Where the heard player of this page was in the last minute, to find when live lines were said. */
const playerLog = new PlayerLog();
/** The video that the list shows as the present one, and its player if its lines can be jumped to. */
let present: { video: number; title: string; player: HTMLMediaElement | undefined } | undefined;

function showVideo(video: number, title: string, player: HTMLMediaElement | undefined): void {
  if (present?.video === video && present.title === title && present.player === player) return;
  present = { video, title, player };
  void overlay?.then((opened) => opened.showVideo(video, player));
}

/** Of a livestream, only the last minutes can be reached, or nothing. */
function isReachable({ duration, currentTime, seekable }: HTMLMediaElement): boolean {
  if (duration !== Infinity) return true;
  for (let i = 0; i < seekable.length; i++) {
    if (seekable.start(i) <= currentTime && currentTime <= seekable.end(i)) return true;
  }
  return false;
}

/** Notes which video is in the player, and where it is. */
function followVideo(players: HTMLMediaElement[], readAhead: HTMLMediaElement | undefined): void {
  if (!transcript) return;
  const heard = readAhead && isHeard(readAhead) ? readAhead : players.find(isHeard);
  const player = heard ?? players.find((each) => each === lastCaptioned);
  if (!player) {
    if (!present) return;
    playerLog.note(epochNow(), present.video, 0, 1, false);
    return showVideo(present.video, present.title, undefined);
  }
  const { key, title } = videoIn(player);
  const video = transcript.startVideo(key, title);
  // Its player runs ahead of what is heard, and a jump would empty the sound that waits.
  const isProtected = isProtectedMusic(player);
  const isRunning = !player.seeking && player.readyState > player.HAVE_CURRENT_DATA;
  const isKnown = player === heard && isRunning && !isProtected && isReachable(player);
  playerLog.note(epochNow(), video, player.currentTime, player.playbackRate, isKnown);
  showVideo(video, title, isProtected ? undefined : player);
}

function addLine(line: Line): void {
  if (overlay) void overlay.then((opened) => opened.addLine(line));
  else transcript?.add(line);
}

/** Lists a line of a player in a frame, which cannot be jumped to from here. */
function addFrameLine(line: SaidLine, key: string, title: string): void {
  if (!transcript) return;
  const video = transcript.startVideo(key, title);
  addLine({ ...line, video });
  // The page's own video keeps its buttons while it is in its player.
  if (!present?.player) showVideo(video, title, undefined);
}

/** Lists what was captioned live. A frame's player can be heard as well, and then nobody knows who said it. */
function addLiveLine(event: Upcoming['event']): void {
  const { startedAt = undefined, durationSeconds = 0 } = event.type === 'caption' ? event.caption : {};
  const clock = startedAt ?? epochNow();
  const isInFrame = [...playerStates].some(([frameId, state]) => frameId !== OWN_PLAYERS && state === 'playing');
  const span = startedAt === undefined || isInFrame ? undefined : playerLog.spanOf(clock, durationSeconds);
  if (span) return addLine({ ...lineOf(event, { at: span.at, end: span.end, clock }), video: span.video });
  const line = lineOf(event, { clock });
  if (present && lastCaptioned && !isInFrame) addLine({ ...line, video: present.video });
  else addFrameLine(line, 'frames', document.title);
}

/** Undefined while no player of this frame is heard. One in another frame may be, with a speed of its own. */
let toldSpeed: number | undefined;

function tellSpeed(player: HTMLMediaElement | undefined): void {
  if (!feeder?.running) return;
  const speed = player && (headStart.isFast(player) ? 1 : player.playbackRate);
  if (speed === toldSpeed) return;
  toldSpeed = speed;
  if (speed !== undefined) tellEngine({ target: 'engine', type: 'speed', speed });
}

/** Captions wait while the viewer pauses what was captioned. */
function followPlayers(): void {
  const players = [...document.querySelectorAll<HTMLMediaElement>('video, audio')];
  const readAhead = feeder?.player;
  lastCaptioned = players.find((player) => isCaptioned(player, readAhead)) ?? lastCaptioned;
  tellPlayers(playerState(players, lastCaptioned, readAhead));
  tellSpeed(players.find(isHeard));
  followVideo(players, readAhead);
}

/** Whether a player is captioned whose sound comes out, or is read ahead. */
function isAnythingCaptioned(): boolean {
  const readAhead = feeder?.player;
  const players = [...document.querySelectorAll<HTMLMediaElement>('video, audio')];
  const isOwn = players.some((player) => isCaptioned(player, readAhead) && (player === readAhead || player.volume > 0));
  return isOwn || [...playerStates].some(([frameId, state]) => frameId !== OWN_PLAYERS && state === 'playing');
}

/** Since when the main video has played muted and without captions. */
let mutedSince: number | undefined;
let mutedHintShown = false;

/** Without a reason, a muted video without captions looks broken. */
function explainMuted(now: number): void {
  if (!feeder?.running) return;
  const video = isAnythingCaptioned() ? undefined : mainVideo();
  if (!video || !isPlaying(video) || !(video.muted || video.volume === 0)) {
    mutedSince = undefined;
    return;
  }
  mutedSince ??= now;
  if (now - mutedSince < (isFrame ? MUTED_HINT_IN_FRAME_AFTER_MS : MUTED_HINT_AFTER_MS)) return;
  void overlay?.then((view) => view.showTracks());
  if (mutedHintShown) return;
  mutedHintShown = true;
  void tellMuted();
}

async function tellMuted(): Promise<void> {
  const { silent } = await loadSettings();
  await showHint(
    silent
      ? 'This video is muted, so there is nothing to caption. Turn its sound on. You will not hear it.'
      : 'This video is muted, so there is nothing to caption. To watch without sound, turn on "Keep captioned tabs silent" in Earsight and turn the video\'s sound on.',
  );
}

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

/**
 * Another video or an advert may be in another language. While it is muted and not read ahead, the one heard before
 * still counts.
 */
function searchLanguage(player: HTMLMediaElement): void {
  if (!feeder?.running || (player.muted && player !== feeder.player) || !newSongs.delete(player)) return;
  void chrome.runtime.sendMessage({ target: 'background', type: 'redetect' } satisfies BackgroundCommand);
}

function listen(): void {
  feeder ??= new AheadFeeder(
    tellEngine,
    (upcoming, seconds, line) => void showAhead(upcoming, seconds, line),
    readRange,
    () => void showHint('Reload this page to get captions before the words are heard.'),
    (player) => {
      followPlayers();
      searchLanguage(player);
    },
  );
  feeder.start();
  toldState = undefined;
  toldSpeed = undefined;
  mutedHintShown = false;
  followPlayers();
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
    if (fast) void showHint('This music is protected, so its first lines are captioned live. After about 15 s they come before they are sung.');
    else void tellLateSound();
  }
  delayTold = { state, fast };
  tellEngine({ target: 'engine', type: 'sound-delay', state, fast, at: epochNow() });
}

async function tellLateSound(): Promise<void> {
  // Without sound, there is none that starts late.
  if ((await loadSettings()).silent) return;
  await showHint('This music is protected, so its sound starts after 9 s and the captions come first. The popup can turn this off.');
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

async function showAhead(event: Upcoming['event'], seconds: number, { at, end }: { at: number; end: number }): Promise<void> {
  const player = feeder?.player ?? lastCaptioned;
  if (player) {
    const { key, title } = videoIn(player);
    const line = lineOf(event, { at, end, clock: epochNow() });
    if (transcript) addLine({ ...line, video: transcript.startVideo(key, title) });
    else tellPageAround({ type: 'line', line, video: key, title });
  }
  const view = await open();
  if (event.type === 'caption') view.showCaption(event.caption, seconds);
  else view.showSkipped(event.seconds);
}

/** Captions that still come leave the reason why they stopped on screen. */
function followProblem({ type }: EngineEvent): void {
  if (type === 'error') {
    problemShown = true;
    clearTimeout(problemTimer);
    // Without "stopped" captions run on, and the reason must not stay for good.
    problemTimer = setTimeout(() => {
      problemShown = false;
      void overlay?.then((view) => view.setStatus(undefined));
    }, PROBLEM_VISIBLE_MS);
  } else if (type === 'downloading' || type === 'loading' || type === 'listening') {
    // Captions may have been started again while the problem was still shown.
    problemShown = false;
    clearTimeout(problemTimer);
  }
}

async function show(event: EngineEvent): Promise<void> {
  if (event.type === 'upcoming') {
    if (isFrame) mutedSince = undefined;
    return feeder?.onUpcoming(event);
  }
  if (event.type === 'ahead-refused') return feeder?.onRefused(event);
  if (event.type === 'stopped') {
    feeder?.stop();
    playerStates.clear();
    headStart.reset();
    if (!problemShown) return close();
    clearTimeout(problemTimer);
    problemTimer = setTimeout(() => void close(), PROBLEM_VISIBLE_MS);
    return;
  }
  if (isFrame) {
    if (event.type === 'listening') listen();
    else if (event.type === 'preview' || event.type === 'caption') mutedSince = undefined;
    return;
  }
  followProblem(event);
  const view = await open();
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
      addLiveLine(event);
      return view.showCaption(event.caption);
    case 'skipped':
      addLiveLine(event);
      return view.showSkipped(event.seconds);
    case 'error':
      return view.showProblem(event.message);
  }
}

if (!globalThis.captionsInjected) {
  globalThis.captionsInjected = true;
  chrome.runtime.onMessage.addListener((message: Message, _sender, reply: (hasLines: boolean) => void) => {
    if (message.target === 'overlay') void show(message.event);
    else if (message.target !== 'page') return;
    else if (message.type === 'players') notePlayers(message.frameId, message.state);
    else if (message.type === 'line') addFrameLine(message.line, `frame ${message.frameId} ${message.video}`, message.title);
    else if (message.type === 'has-lines') reply(transcript !== undefined && transcript.lines.length > 0);
    else void readLines();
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
  const changes = ['playing', 'waiting', 'timeupdate', 'pause', 'ended', 'seeking', 'seeked', 'ratechange', 'emptied', 'volumechange'];
  for (const type of changes) {
    document.addEventListener(
      type,
      ({ target, timeStamp }) => {
        // A player without its video is paused too, but not by the viewer.
        if (type === 'emptied' && target === lastCaptioned) lastCaptioned = undefined;
        followPlayers();
        explainMuted(timeStamp);
      },
      { capture: true },
    );
  }
  // The page around a frame outlives it, and would wait for a player that is gone.
  window.addEventListener('pagehide', () => {
    tellPlayers('gone');
    // It can come back, after a page whose player had another speed.
    toldSpeed = undefined;
  });
  onSettingsChanged((settings) => void overlay?.then((view) => view.applySettings(settings)));
  onSettingsChanged(({ playProtectedLate }) => {
    playLate = playProtectedLate;
    if (!playLate) playOnTime();
    else if (feeder?.running) delayPlayingSound();
  });
}
