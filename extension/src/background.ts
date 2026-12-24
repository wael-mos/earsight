import { AHEAD_SCRIPT_IDS, aheadScripts, coveredSites } from './ahead-sites.ts';
import { loadState, nextState, saveState, STOPPED } from './engine-state.ts';
import {
  describeError,
  type BackgroundCommand,
  type EngineCommand,
  type EngineEvent,
  type FileSound,
  type Message,
  type Reply,
} from './messages.ts';
import { Mp3FileSound } from './mp3-sound.ts';
import { Mp4FileSound } from './mp4-file-sound.ts';
import { loadSettings } from './settings.ts';

/** About an hour of MP3 at 128 kbit/s. What comes later in a longer file is captioned live. */
const MAX_FILE_BYTES = 64 * 1024 * 1024;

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

/** Returns whether the tab shows a page that had no overlay yet. */
async function showOverlay(tabId: number): Promise<boolean> {
  const [page] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => globalThis.captionsInjected === true,
  });
  // Players are often in frames. Frames the extension may not enter are left out.
  await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['content.js'] });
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

chrome.runtime.onMessage.addListener((message: Message, sender, reply: (reply: Reply) => void) => {
  if (message.target === 'ui') {
    void inOrder(() => relay(message));
    return false;
  }
  if (message.target !== 'background') return false;
  if (message.type === 'frame') {
    void inOrder(() => joinFrame(sender)).catch((error: unknown) => console.error('Captions could not join a frame', error));
    return false;
  }
  run(message).then(
    () => reply({ ok: true }),
    (error: unknown) => reply({ ok: false, message: describeError(error) }),
  );
  return true;
});

/**
 * Reads a plain sound file that a page plays, from its start, as the player downloads it too. Only the extension may
 * read it: the file usually comes from another site, as Bandcamp's do.
 */
async function readFile(url: string, port: chrome.runtime.Port, signal: AbortSignal): Promise<void> {
  const response = await fetch(url, { signal });
  if (!response.ok || !response.body) throw new Error(`The sound file answered ${response.status}.`);
  const type = response.headers.get('content-type') ?? '';
  const path = new URL(response.url).pathname;
  const sound = /mpeg|mp3/.test(type) || /\.mp3$/i.test(path) ? new Mp3FileSound()
    : /mp4|m4a|aac/.test(type) || /\.(m4a|mp4)$/i.test(path) ? new Mp4FileSound()
    : undefined;
  if (!sound) throw new Error(`Sound files of type ${type || 'unknown'} cannot be read ahead.`);
  const reader = response.body.getReader();
  let read = 0;
  for (let part = await reader.read(); !part.done && read <= MAX_FILE_BYTES; part = await reader.read()) {
    const chunk = part.value;
    read += chunk.length;
    for (const { init, bytes, startSeconds, endSeconds } of sound.push(chunk)) {
      port.postMessage({ piece: { init: init.toBase64(), bytes: bytes.toBase64(), startSeconds, endSeconds } } satisfies FileSound);
    }
  }
  await reader.cancel();
  port.postMessage({ end: true } satisfies FileSound);
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'ahead-file') return;
  const reading = new AbortController();
  port.onDisconnect.addListener(() => reading.abort());
  port.onMessage.addListener(({ url }: { url: string }) => {
    readFile(url, port, reading.signal).catch((error: unknown) => {
      if (!reading.signal.aborted) port.postMessage({ error: describeError(error) } satisfies FileSound);
    });
  });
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
      return false;
    });
    if (!isNewPage) return;
    await tellEngine({ target: 'engine', type: 'redetect' });
    // The new page has not heard that captions are on, and it may have sound to hand over.
    if (state.phase === 'listening') {
      await chrome.tabs.sendMessage(tabId, { target: 'overlay', event: { target: 'ui', type: 'listening' } });
    }
  });
});

chrome.runtime.onStartup.addListener(() => void saveState(STOPPED));
