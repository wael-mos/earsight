import { coveredSites, siteToAsk } from './ahead-sites.ts';
import { loadState, type EngineState } from './engine-state.ts';
import { LANGUAGES } from './languages.ts';
import { describeError, type BackgroundCommand, type PageCommand, type Reply } from './messages.ts';
import { downloadBytes, MODELS, modelsFor, type ModelName } from './models.ts';
import { DEFAULT_SETTINGS, loadSettings, saveSettings, type Settings } from './settings.ts';

const find = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const toggle = find<HTMLButtonElement>('toggle');
const status = find('status');
const progress = find<HTMLProgressElement>('progress');
const detected = find('detected');
const language = find<HTMLSelectElement>('language');
const model = find<HTMLSelectElement>('model');
const textSize = find<HTMLInputElement>('textSize');
const backgroundOpacity = find<HTMLInputElement>('backgroundOpacity');
const textColor = find<HTMLInputElement>('textColor');
const backgroundColor = find<HTMLInputElement>('backgroundColor');
const lines = find<HTMLSelectElement>('lines');
const markSpeakers = find<HTMLInputElement>('markSpeakers');
const everySite = find<HTMLInputElement>('everySite');
const playProtectedLate = find<HTMLInputElement>('playProtectedLate');
const silent = find<HTMLInputElement>('silent');

const names = new Intl.DisplayNames(undefined, { type: 'language' });
const gigabytes = (name: ModelName) => downloadBytes(modelsFor(name, undefined)) / 1e9;

const STATUS: Record<EngineState['phase'], string> = {
  stopped: 'Captions any sound playing in this tab.',
  starting: 'Starting…',
  downloading: 'Downloading the caption model. This happens once.',
  loading: 'Preparing captions…',
  listening: 'Captions are on.',
};

async function tell(command: BackgroundCommand): Promise<void> {
  const reply = await chrome.runtime.sendMessage<BackgroundCommand, Reply>(command);
  if (!reply.ok) throw new Error(reply.message);
}

function showProblem(error: unknown): void {
  status.textContent = describeError(error);
  status.classList.add('problem');
}

let state: EngineState;

function showState(next: EngineState): void {
  state = next;
  const active = next.phase !== 'stopped';
  toggle.textContent = active ? 'Stop captions' : 'Start captions';
  toggle.classList.toggle('active', active);
  status.textContent = next.problem ?? STATUS[next.phase];
  status.classList.toggle('problem', next.problem !== undefined);
  progress.hidden = next.phase !== 'downloading';
  progress.value = next.progress ?? 0;
  detected.hidden = next.language === undefined;
  if (next.language) find('detected-language').textContent = `Detected: ${names.of(next.language)}.`;
  const facts = [
    next.latencyMs === undefined ? '' : `Last caption took ${Math.round(next.latencyMs)} ms.`,
    next.skippedSeconds === 0 ? '' : `${Math.round(next.skippedSeconds)} s could not be captioned.`,
  ];
  find('stats').textContent = facts.join(' ').trim();
  void showReadButton();
}

const askPage = <T>(command: PageCommand) => chrome.tabs.sendMessage<PageCommand, T>(tab!.id!, command, { frameId: 0 });

/** The page keeps what was said, also after captions stopped. One that was never captioned does not answer. */
async function showReadButton(): Promise<void> {
  find('said').hidden = !(await askPage<boolean>({ target: 'page', type: 'has-lines' }).catch(() => false));
}

function showSettings(settings: Settings): void {
  language.value = settings.language;
  model.value = settings.model;
  textSize.valueAsNumber = settings.textSize;
  backgroundOpacity.valueAsNumber = settings.backgroundOpacity;
  textColor.value = settings.textColor;
  backgroundColor.value = settings.backgroundColor;
  lines.value = String(settings.lines);
  markSpeakers.checked = settings.markSpeakers;
  playProtectedLate.checked = settings.playProtectedLate;
  silent.checked = settings.silent;
  const sample = document.querySelector<HTMLElement>('#preview span')!;
  sample.style.fontSize = `${settings.textSize * 3.6}px`;
  sample.style.color = settings.textColor;
  const alpha = `${settings.backgroundOpacity}%`;
  sample.style.background = `color-mix(in srgb, ${settings.backgroundColor} ${alpha}, transparent)`;
}

async function change(changes: Partial<Settings>): Promise<void> {
  await saveSettings(changes);
  showSettings(await loadSettings());
}

const listed = LANGUAGES.map((code) => [code, names.of(code) ?? code] as const).sort((a, b) => a[1].localeCompare(b[1]));
language.append(new Option('Automatic', 'auto'), ...listed.map(([code, name]) => new Option(name, code)));
const modelNames = Object.keys(MODELS) as ModelName[];
model.append(...modelNames.map((name) => new Option(`${MODELS[name].label} (${gigabytes(name).toFixed(1)} GB)`, name)));

const ASKED = 'aheadAsked';

/** Where the page's frames come from, since players are often in one. Nothing on pages the extension may not read. */
async function frameUrls(tabId: number): Promise<string[]> {
  const read = () => [...document.querySelectorAll('iframe')].map(({ src }) => src).filter((src) => /^https?:/.test(src));
  const [page] = await chrome.scripting.executeScript({ target: { tabId }, func: read }).catch(() => []);
  return page?.result ?? [];
}

/** A site, the page's or a frame's, is asked about once, when captions start there. Reading ahead begins with its next page. */
async function readAheadQuestion(tab: chrome.tabs.Tab | undefined): Promise<{ sites: string[]; asked: string[] } | undefined> {
  if (tab?.id === undefined) return undefined;
  const asked = ((await chrome.storage.local.get(ASKED))[ASKED] as string[] | undefined) ?? [];
  const found = [tab.url, ...(await frameUrls(tab.id))].map((url) => siteToAsk(url, coveredSites()));
  const sites: string[] = [];
  for (const site of new Set(found)) {
    if (site && !asked.includes(site) && !(await chrome.permissions.contains({ origins: [site] }))) sites.push(site);
  }
  return sites.length > 0 ? { sites, asked } : undefined;
}

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const question = await readAheadQuestion(tab);

toggle.onclick = async () => {
  toggle.disabled = true;
  try {
    if (state.phase !== 'stopped') await tell({ target: 'background', type: 'stop' });
    else {
      // Sent first, because the browser's question can close this popup. Asked during the click, as it must be.
      const starting = tell({ target: 'background', type: 'start', tabId: tab!.id! });
      if (question) {
        void chrome.storage.local.set({ [ASKED]: [...question.asked, ...question.sites] });
        void chrome.permissions.request({ origins: question.sites }).catch(() => undefined);
      }
      await starting;
    }
  } catch (error) {
    showProblem(error);
  } finally {
    toggle.disabled = false;
  }
};
find('read').onclick = () => {
  // The keyboard belongs to the page once this popup is closed.
  askPage({ target: 'page', type: 'read-lines' }).then(() => window.close(), showProblem);
};

/** Sound files often come from other sites, such as Bandcamp's, which no question about one site could foresee. */
const EVERY_SITE = ['https://*/*', 'http://*/*'];
everySite.checked = await chrome.permissions.contains({ origins: EVERY_SITE });
everySite.onchange = async () => {
  const permissions = { origins: EVERY_SITE };
  await (everySite.checked ? chrome.permissions.request(permissions) : chrome.permissions.remove(permissions)).catch(showProblem);
  everySite.checked = await chrome.permissions.contains(permissions);
};

find('redetect').onclick = () => {
  detected.hidden = true;
  tell({ target: 'background', type: 'redetect' }).catch(showProblem);
};

async function changeEngine(changes: Partial<Settings>): Promise<void> {
  await change(changes);
  if (state.phase !== 'stopped') status.textContent = 'Stop and start captions to use this.';
}
language.onchange = () => void changeEngine({ language: language.value });
model.onchange = () => void changeEngine({ model: model.value as ModelName });
textSize.oninput = () => void change({ textSize: textSize.valueAsNumber });
backgroundOpacity.oninput = () => void change({ backgroundOpacity: backgroundOpacity.valueAsNumber });
textColor.oninput = () => void change({ textColor: textColor.value });
backgroundColor.oninput = () => void change({ backgroundColor: backgroundColor.value });
lines.onchange = () => void change({ lines: Number(lines.value) });
markSpeakers.onchange = () => void change({ markSpeakers: markSpeakers.checked });
playProtectedLate.onchange = () => void change({ playProtectedLate: playProtectedLate.checked });
silent.onchange = () => void change({ silent: silent.checked });
find('reset').onclick = () => {
  const { model: _model, language: _language, playProtectedLate: _late, silent: _silent, ...appearance } = DEFAULT_SETTINGS;
  void change(appearance);
};

showSettings(await loadSettings());
showState(await loadState());
chrome.storage.session.onChanged.addListener(() => void loadState().then(showState));
