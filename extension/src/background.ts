import { partOf } from './ahead-file.ts';
import { AHEAD_SCRIPT_IDS, aheadScripts, coveredSites } from './ahead-sites.ts';
import { loadState, nextState, saveState, STOPPED } from './engine-state.ts';
import {
  describeError,
  type BackgroundCommand,
  type EngineCommand,
  type EngineEvent,
  type FilePart,
  type FileReply,
  type Message,
  type PlayersMessage,
  type Reply,
} from './messages.ts';
import type { PlayerState } from './player-state.ts';
import { loadSettings } from './settings.ts';

let tasks: Promise<unknown> = Promise.resolve();
/** Runs state changes one after another, so that none overwrites another. */
function inOrder<T>(task: () => Promise<T>): Promise<T> {
  const result = tasks.then(task);
  tasks = result.catch(() => undefined);
  return result;
}

async function ensureEngine(): Promise<void> {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
  });
  if (contexts.length > 0) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: [chrome.offscreen.Reason.USER_MEDIA],
    justification: 'Captures the audio of the tab you caption and transcribes it on this computer.',
  });
}

async function tellEngine(command: EngineCommand): Promise<void> {
  const reply = await chrome.runtime.sendMessage<EngineCommand, Reply>(command);
  if (!reply.ok) throw new Error(reply.message);
}

/** Adds the reader to frames that were loaded without it, before Earsight came or before their site was allowed. */
async function addReader(tabId: number): Promise<void> {
  const frames = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    world: 'MAIN',
    func: () => Symbol.for('earsight') in window,
  });
  const frameIds = frames.filter(({ result }) => result === false).map(({ frameId }) => frameId);
  if (frameIds.length === 0) return;
  await chrome.scripting.executeScript({ target: { tabId, frameIds }, world: 'MAIN', files: ['ahead-reader.js'] });
}

/** Returns whether the tab shows a page that had no overlay yet. */
async function showOverlay(tabId: number): Promise<boolean> {
  const [page] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => globalThis.captionsInjected === true,
  });
  // Players are often in frames. Frames the extension may not enter are left out.
  await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['content.js'] });
  // Without it, a frame that closed in the meantime for example, the page is still captioned live.
  await addReader(tabId).catch((error: unknown) => console.warn('This page cannot be read ahead', error));
  return page?.result !== true;
}

/** A frame that loaded after captions started, such as a player that appeared on the page, gets them too. */
async function joinFrame({ tab, frameId }: chrome.runtime.MessageSender): Promise<void> {
  const state = await loadState();
  if (tab?.id === undefined || frameId === undefined || state.tabId !== tab.id || state.phase === 'stopped') return;
  await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [frameId] }, files: ['content.js'] });
  if (state.phase !== 'listening') return;
  await chrome.tabs.sendMessage(tab.id, { target: 'overlay', event: { target: 'ui', type: 'listening' } }, { frameId });
}

/** Captions of a player in a frame are often shown by the page around it, which cannot see that player. */
async function tellPage({ tab, frameId }: chrome.runtime.MessageSender, playerState: PlayerState): Promise<void> {
  const { tabId } = await loadState();
  if (tab?.id === undefined || frameId === undefined || tabId !== tab.id) return;
  const message: PlayersMessage = { target: 'page', frameId, state: playerState };
  // The frame may have told this because the whole page is closing.
  await chrome.tabs.sendMessage(tab.id, message, { frameId: 0 }).catch(() => undefined);
}

async function start(tabId: number): Promise<void> {
  try {
    await showOverlay(tabId);
  } catch (cause) {
    throw new Error('The browser does not allow extensions on this page. Try a normal website.', { cause });
  }
  await ensureEngine();
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  const { model, language } = await loadSettings();
  await inOrder(() => saveState({ ...STOPPED, phase: 'starting', tabId }));
  const settings = language === 'auto' ? { model } : { model, language };
  await tellEngine({ target: 'engine', type: 'start', streamId, tabId, settings });
}

const stop = () => tellEngine({ target: 'engine', type: 'stop' });
const playOnTime = () => tellEngine({ target: 'engine', type: 'sound-delay', state: 'off', fast: false, at: Date.now() });

async function run(command: BackgroundCommand): Promise<void> {
  try {
    if (command.type === 'start') await start(command.tabId);
    else if (command.type === 'stop') await stop();
    else await tellEngine({ target: 'engine', type: 'redetect' });
  } catch (error) {
    await inOrder(() => saveState({ ...STOPPED, problem: describeError(error) }));
    throw error;
  }
}

async function relay(event: EngineEvent): Promise<void> {
  const state = await loadState();
  const next = nextState(state, event);
  if (next !== state) await saveState(next);
  if (state.tabId === undefined) return;
  // The tab may be between pages or already closed, in which case there is nobody to show this to.
  await chrome.tabs.sendMessage(state.tabId, { target: 'overlay', event }).catch(() => undefined);
}

/**
 * Reads a part of a plain sound file that a page plays. Only the extension may read it: the file usually comes from
 * another site, as Bandcamp's do.
 */
async function readFile({ url, start, length }: Extract<BackgroundCommand, { type: 'read-file' }>): Promise<FilePart> {
  const response = await fetch(url, { headers: { Range: `bytes=${start}-${start + length - 1}` } });
  return partOf(response, start, length);
}

chrome.runtime.onMessage.addListener((message: Message, sender, reply: (reply: Reply | FileReply) => void) => {
  if (message.target === 'ui') {
    void inOrder(() => relay(message));
    return false;
  }
  if (message.target !== 'background') return false;
  if (message.type === 'frame') {
    void inOrder(() => joinFrame(sender)).catch((error: unknown) => console.error('Captions could not join a frame', error));
    return false;
  }
  if (message.type === 'players') {
    void inOrder(() => tellPage(sender, message.state));
    return false;
  }
  if (message.type === 'read-file') {
    readFile(message).then(
      (part) => reply({ ok: true, part }),
      (error: unknown) => reply({ ok: false, message: describeError(error) }),
    );
    return true;
  }
  run(message).then(
    () => reply({ ok: true }),
    (error: unknown) => reply({ ok: false, message: describeError(error) }),
  );
  return true;
});

/** Reads the sound ahead on every site the user allowed, from its next page on. */
async function readAheadOnAllowedSites(): Promise<void> {
  const { origins = [] } = await chrome.permissions.getAll();
  const scripts = aheadScripts(origins, coveredSites());
  const registered = await chrome.scripting.getRegisteredContentScripts({ ids: AHEAD_SCRIPT_IDS });
  if (registered.length > 0) await chrome.scripting.unregisterContentScripts({ ids: registered.map(({ id }) => id) });
  if (scripts.length > 0) await chrome.scripting.registerContentScripts(scripts);
}

const syncAheadSites = () =>
  void readAheadOnAllowedSites().catch((error: unknown) => console.error('Reading ahead could not be set up', error));
chrome.runtime.onInstalled.addListener(syncAheadSites);
chrome.permissions.onAdded.addListener(syncAheadSites);
chrome.permissions.onRemoved.addListener(syncAheadSites);

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== 'toggle-captions' || tab?.id === undefined) return;
  const tabId = tab.id;
  void loadState()
    .then((state) =>
      run(
        state.phase === 'stopped'
          ? { target: 'background', type: 'start', tabId }
          : { target: 'background', type: 'stop' },
      ),
    )
    .catch(() => chrome.action.openPopup());
});

chrome.tabs.onUpdated.addListener((tabId, { status }) => {
  if (status !== 'complete') return;
  void inOrder(async () => {
    const state = await loadState();
    if (state.tabId !== tabId) return;
    const isNewPage = await showOverlay(tabId).catch(async () => {
      await saveState({ ...state, problem: 'This tab moved to another site. Stop and start again to show captions here.' });
      await playOnTime();
      return false;
    });
    // An address change inside one page keeps its player, and so its delay.
    if (!isNewPage) return;
    // The player of the page before is gone. This page asks for a delay itself once it hears that captions are on.
    await playOnTime();
    await tellEngine({ target: 'engine', type: 'redetect' });
    // The new page has not heard that captions are on, and it may have sound to hand over.
    if (state.phase === 'listening') {
      await chrome.tabs.sendMessage(tabId, { target: 'overlay', event: { target: 'ui', type: 'listening' } });
    }
  });
});

chrome.runtime.onStartup.addListener(() => void saveState(STOPPED));
