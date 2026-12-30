import { pageStarts } from './caption-pages.ts';
import { HeldTimers } from './held-timers.ts';
import type { Caption, Preview } from './messages.ts';
import { captionSize } from './overlay-layout.ts';
import { saveSettings, type Settings } from './settings.ts';
import type { SiteAdapter } from './site-adapters.ts';
import { fileName, gapText, timeLabel, toSrt, toText, type Line, type Transcript } from './transcript.ts';

const BEHIND_MS = 3_000;
const HINT_VISIBLE_MS = 12_000;
const MIN_VISIBLE_MS = 5_000;
const MS_PER_CHARACTER = 70;
const MIN_VIDEO_AREA = 200 * 110;
/** The browser's own controls: how far captions move up for them, and how long they stay after the pointer moved. */
const CONTROLS_PX = 48;
const CONTROLS_VISIBLE_MS = 3_000;
/** What the captions take at most, in text heights: each line, and the padding of the bar. */
const LINE_HEIGHT = 1.35;
const BAR_PADDING = 0.6;
/** The button above the captions. */
const HISTORY_BUTTON_PX = 34;
const PANEL_HEIGHT_PX = 460;
/** With less room than this beside the captions, the panel covers them. */
const MIN_PANEL_HEIGHT_PX = 200;
const PANEL_WIDTH_PX = 640;
const MIN_PANEL_WIDTH_PX = 360;
const PANEL_GAP_PX = 8;
const FILE_KEPT_MS = 60_000;
const DASH = '– ';
// The first voice has the viewer's own text colour. These are light, so they only suit dark backgrounds.
const OTHER_VOICE_COLORS = ['#ffe45c', '#7fe0ff', '#9bf29b', '#ffb3dc', '#ffc58a', '#c0adff', '#ff9482'];

const STYLES = `
  .bar {
    position: relative; width: min(100%, 34em); margin: 0 auto; padding: .3em .7em; box-sizing: border-box;
    border-radius: .25em; background: var(--background); color: var(--text); pointer-events: auto; cursor: grab;
    font: 500 var(--size)/1.35 system-ui, sans-serif; text-align: start; overflow-wrap: anywhere;
    user-select: none; touch-action: none;
  }
  .bar:active { cursor: grabbing; }
  /* Shadows instead of a stroke, because they also go around the underline of uncertain words. */
  .bar.outlined {
    --edge: max(1px, .05em); --back: calc(var(--edge) * -1);
    text-shadow:
      var(--edge) 0 #000, var(--back) 0 #000, 0 var(--edge) #000, 0 var(--back) #000,
      var(--edge) var(--edge) #000, var(--back) var(--edge) #000, var(--edge) var(--back) #000, var(--back) var(--back) #000;
  }
  .bar[hidden], .transcript[hidden], .status[hidden] { display: none; }
  /* Long phrases wrap, so the height is limited in lines. The newest lines stay and older ones leave at the top. */
  .phrases {
    display: flex; flex-direction: column; justify-content: flex-end; overflow: hidden;
    line-height: calc(var(--size) * 1.35); max-height: calc(var(--size) * 1.35 * var(--lines));
  }
  .phrase { flex: none; margin: 0; }
  .tentative { opacity: .7; }
  .uncertain { font-style: italic; text-decoration: underline dotted; text-underline-offset: .2em; }
  .uncertain::before { content: '(?) '; font-style: normal; display: inline-block; white-space: pre; }
  .skipped { opacity: .85; font-size: .8em; }
  .status { margin: 0; font-size: .75em; }
  .history {
    position: absolute; right: 0; bottom: 100%; margin: 0; padding: .35em .8em; border: 0; border-radius: .4em;
    background: #000d; color: #fff; font: 500 14px/1.4 system-ui, sans-serif; cursor: pointer; opacity: 0;
  }
  .bar:hover .history, .history:focus-visible, .history[aria-expanded='true'] { opacity: 1; }
  .history:focus-visible { outline: 2px solid #fff; }
  /* The colours and shapes of the popup. */
  .transcript {
    --surface: #16181d; --raised: #23262e; --text: #f2f3f5; --muted: #b3b8c2; --accent: #ffd24a; --line: #3a3f4a;
    --space: 8px; --radius: 6px;
    color-scheme: dark; scrollbar-color: var(--muted) var(--surface);
    position: fixed; z-index: 1; display: flex; flex-direction: column; box-sizing: border-box; overflow: hidden;
    border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--text);
    box-shadow: 0 8px 32px #0008; pointer-events: auto; font: 400 14px/1.45 system-ui, sans-serif; text-align: start;
  }
  .transcript :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .tools {
    flex: none; display: flex; flex-wrap: wrap; align-items: center; gap: var(--space); padding: var(--space);
    border-bottom: 1px solid var(--line);
  }
  .find { flex: 1 1 340px; display: flex; align-items: center; gap: var(--space); min-width: 0; }
  .find input { flex: 1; min-width: 0; cursor: text; }
  .find input::placeholder { color: var(--muted); opacity: 1; }
  .count { flex: none; color: var(--muted); font-variant-numeric: tabular-nums; }
  .tools input, .tools button {
    box-sizing: border-box; height: 32px; margin: 0; padding: 0 12px; border: 1px solid var(--line);
    border-radius: var(--radius); background: var(--raised); color: inherit; font: inherit;
  }
  .tools button { flex: none; cursor: pointer; }
  .tools button.icon { width: 32px; padding: 0; }
  .tools button:hover:enabled { border-color: var(--muted); }
  .tools button:disabled { color: var(--muted); border-style: dashed; cursor: default; }
  .tools .close { margin-inline-start: auto; }
  .note { flex: none; margin: 0; padding: var(--space) calc(var(--space) * 2); color: var(--muted); font-size: 13px; }
  .note:empty { display: none; }
  .panel {
    flex: 0 1 auto; min-height: 0; margin: 0; padding: var(--space); overflow-y: auto; overscroll-behavior: contain;
    list-style: none; font-size: 16px; line-height: 1.5; user-select: text;
  }
  .panel:focus-visible { outline-offset: -2px; }
  .panel:empty::before { content: 'Nothing has been said yet.'; padding: var(--space); color: var(--muted); }
  /* Rows out of sight are not laid out, which keeps thousands of them quick. */
  .row {
    display: grid; grid-template-columns: 76px 1fr; align-items: baseline; column-gap: var(--space);
    padding: calc(var(--space) / 2) var(--space); border-inline-start: 3px solid transparent; border-radius: var(--radius);
    content-visibility: auto; contain-intrinsic-size: auto 32px;
  }
  /* Titles and times are drawn from attributes, so that the text of the list is only what was said. */
  .row[data-title]::before {
    content: attr(data-title); grid-column: 1 / -1; padding: var(--space) 0 calc(var(--space) / 2);
    color: var(--muted); font-size: 13px; font-weight: 600; overflow-wrap: anywhere;
  }
  .row .phrase { min-width: 0; overflow-wrap: anywhere; }
  .row .skipped { opacity: 1; color: var(--muted); }
  .time {
    justify-self: start; padding: 0 4px; border: 0; border-radius: var(--radius); background: none; color: var(--muted);
    font: 400 13px/1.5 system-ui, sans-serif; font-variant-numeric: tabular-nums;
  }
  .time::before { content: attr(data-time); }
  button.time { color: var(--accent); text-decoration: underline; text-underline-offset: .2em; cursor: pointer; }
  .hit { background: var(--raised); }
  .current { border-color: var(--accent); }
`;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  return node;
}

function button(label: string, onClick: () => void): HTMLButtonElement {
  const node = element('button', '');
  node.type = 'button';
  node.textContent = label;
  node.addEventListener('click', onClick);
  return node;
}

function iconButton(icon: string, label: string, onClick: () => void): HTMLButtonElement {
  const node = button(icon, onClick);
  node.className = 'icon';
  node.ariaLabel = label;
  node.title = label;
  return node;
}

function withOpacity(color: string, percent: number): string {
  const alpha = Math.round((percent / 100) * 255).toString(16).padStart(2, '0');
  return `${color}${alpha}`;
}

function isDark(color: string): boolean {
  const [red, green, blue] = [1, 3, 5].map((start) => Number.parseInt(color.slice(start, start + 2), 16));
  return red! * 0.299 + green! * 0.587 + blue! * 0.114 < 96;
}

/** The dash and colour of each part of a caption. `before` spoke last. An unknown voice gets the viewer's own colour. */
export function voiceMarks(
  speakers: (number | undefined)[],
  before: number | undefined,
  { markSpeakers, backgroundColor }: Pick<Settings, 'markSpeakers' | 'backgroundColor'>,
): { dash: string; color: string }[] {
  const colored = markSpeakers && isDark(backgroundColor);
  return speakers.map((speaker, i) => {
    const changed = i > 0 || (speaker !== undefined && before !== undefined && speaker !== before);
    return {
      dash: changed && markSpeakers ? DASH : '',
      color: speaker && colored ? OTHER_VOICE_COLORS[(speaker - 1) % OTHER_VOICE_COLORS.length]! : '',
    };
  });
}

type Marks = ReturnType<typeof voiceMarks>;

/** The words of a caption, or a stretch of them. */
function phraseOf(
  { text, uncertain, parts }: Pick<Caption, 'text' | 'uncertain' | 'parts'>,
  marks: Marks,
  from = 0,
  to = text.length,
): HTMLElement {
  const phrase = element('p', uncertain ? 'phrase uncertain' : 'phrase');
  for (const [i, { start }] of parts.entries()) {
    const words = text.slice(Math.max(from, start), Math.min(to, parts[i + 1]?.start ?? text.length));
    if (words.trim() === '') continue;
    const { dash, color } = marks[i]!;
    const part = element('span', 'part');
    part.textContent = (start >= from ? dash : '') + words;
    part.style.color = color;
    phrase.append(part);
  }
  if (uncertain) phrase.ariaLabel = `Uncertain: ${text.slice(from, to)}`;
  return phrase;
}

function markerOf(text: string): HTMLElement {
  const marker = element('p', 'phrase skipped');
  marker.textContent = `[${text}]`;
  return marker;
}

/** The page is told nothing about the file, so this cannot say whether the browser kept it. */
function saveFile(name: string, text: string): void {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), FILE_KEPT_MS);
}

/** Said once for each page. */
let keptNoteShown = false;

/** What was said so far: to read again, search, save and jump to. */
class TranscriptPanel {
  readonly root = element('div', 'transcript');
  readonly list = element('ol', 'panel');
  private readonly field = element('input', '');
  private readonly count = element('span', 'count');
  private readonly note = element('p', 'note');
  private readonly stepButtons = [
    iconButton('↑', 'Previous hit', () => this.step(-1)),
    iconButton('↓', 'Next hit', () => this.step(1)),
  ];
  private readonly saveButtons = [
    button('Save text', () => this.saveText()),
    button('Save subtitles', () => this.saveSubtitles()),
  ];
  /** One for each line of the transcript, in the same order. */
  private readonly rows: HTMLElement[] = [];
  private hits: HTMLElement[] = [];
  private current: HTMLElement | undefined;
  /** The only time that Tab stops at. The arrow keys go to the others. */
  private tabStop: HTMLElement | undefined;
  private player: HTMLMediaElement | undefined;

  constructor(
    private readonly transcript: Transcript,
    /** The video in the player now. */
    public video: number,
    public settings: Settings,
    onClose: () => void,
  ) {
    this.root.hidden = true;
    this.root.setAttribute('role', 'dialog');
    this.root.ariaLabel = 'Earlier captions';
    this.field.type = 'search';
    this.field.placeholder = 'Search';
    this.field.ariaLabel = 'Search what was said';
    this.count.setAttribute('role', 'status');
    this.note.setAttribute('role', 'status');
    this.list.setAttribute('role', 'list');
    this.list.ariaLabel = 'What was said';
    this.list.tabIndex = 0;

    const find = element('div', 'find');
    find.append(this.field, this.count, ...this.stepButtons);
    const close = iconButton('✕', 'Close', onClose);
    close.classList.add('close');
    const tools = element('div', 'tools');
    tools.append(find, ...this.saveButtons, close);
    this.root.append(tools, this.note, this.list);

    for (const i of transcript.lines.keys()) this.draw(i);
    this.showHits();
    this.field.addEventListener('input', () => this.search());
    this.root.addEventListener('keydown', (event) => this.onKey(event));
    this.list.addEventListener('click', ({ target }) => {
      const row = target instanceof HTMLButtonElement ? target.parentElement : null;
      const line = row && this.transcript.lines[this.rows.indexOf(row)];
      if (line?.at !== undefined && this.player) this.player.currentTime = line.at;
    });
  }

  get isOpen(): boolean {
    return !this.root.hidden;
  }

  /** To be placed after this, and only then scrolled. */
  open(): void {
    this.root.hidden = false;
    this.note.textContent = keptNoteShown ? '' : 'This list is kept until the page is closed or loaded again.';
    keptNoteShown = true;
    this.tabStop = undefined;
    this.keepTabStop();
  }

  /** At the hit that was looked at last, or else at the newest line. */
  start(): void {
    if (this.current) this.scrollTo(this.current);
    else this.list.scrollTop = this.list.scrollHeight;
    this.field.focus({ preventScroll: true });
    this.field.select();
  }

  add(line: Line): void {
    const atEnd = this.isOpen && this.list.scrollTop + this.list.clientHeight >= this.list.scrollHeight - 8;
    this.keepFocus(() => {
      const { lines } = this.transcript;
      const oldest = lines[0];
      const i = this.transcript.add(line);
      // The oldest line left to make room.
      if (oldest && i > 0 && lines[0] !== oldest) {
        this.rows.shift()!.remove();
        this.drawTitle(0);
      }
      this.draw(i);
      this.showHits();
    });
    if (atEnd) this.list.scrollTop = this.list.scrollHeight;
  }

  /** Only lines of this video can be jumped to, and only with a player. */
  showVideo(video: number, player: HTMLMediaElement | undefined): void {
    this.video = video;
    this.player = player;
    this.keepFocus(() => {
      for (const i of this.rows.keys()) {
        this.drawTitle(i);
        this.drawTime(i);
      }
    });
  }

  private draw(i: number): void {
    const line = this.transcript.lines[i]!;
    const { text, kind, parts } = line;
    const speakers = parts.map(({ speaker }) => speaker);
    const phrase =
      kind === 'words' ? phraseOf(line, voiceMarks(speakers, this.speakerBefore(i), this.settings)) : markerOf(text);
    const row = this.rows[i];
    // A row stays when its line is shown again, because a click on its time may have caused that.
    if (row) row.lastElementChild!.replaceWith(phrase);
    else {
      const added = element('li', 'row');
      added.append(phrase);
      this.rows.push(added);
      this.list.append(added);
    }
    this.drawTitle(i);
    this.drawTime(i);
  }

  /** Above the first line of each video. */
  private drawTitle(i: number): void {
    const { lines, videos } = this.transcript;
    const { video } = lines[i]!;
    const title = lines[i - 1]?.video === video ? '' : videos[video];
    if (title) this.rows[i]!.dataset['title'] = title;
    else delete this.rows[i]!.dataset['title'];
  }

  private drawTime(i: number): void {
    const line = this.transcript.lines[i]!;
    const row = this.rows[i]!;
    const tag = this.player && line.at !== undefined && line.video === this.video ? 'button' : 'span';
    let time = row.querySelector<HTMLElement>('.time');
    if (time?.localName !== tag) {
      time?.remove();
      time = element(tag, 'time');
      if (time instanceof HTMLButtonElement) {
        time.type = 'button';
        time.tabIndex = -1;
      }
      row.prepend(time);
    }
    const label = timeLabel(line);
    time.dataset['time'] = label;
    if (tag === 'button') time.ariaLabel = `Jump to ${label}`;
  }

  private speakerBefore(i: number): number | undefined {
    const { lines } = this.transcript;
    for (let before = i - 1; before >= 0 && lines[before]!.video === lines[i]!.video; before--) {
      const known = lines[before]!.parts.findLast(({ speaker }) => speaker !== undefined);
      if (known) return known.speaker;
    }
    return undefined;
  }

  /** Moves to the first hit from the current one on. */
  private search(): void {
    const from = this.current ? this.rows.indexOf(this.current) : 0;
    this.goTo(undefined);
    this.showHits(from);
    if (this.current) this.scrollTo(this.current);
  }

  private showHits(from = 0): void {
    const found = this.transcript.search(this.field.value);
    for (const row of this.hits) row.classList.remove('hit');
    this.hits = found.map((i) => this.rows[i]!);
    for (const row of this.hits) row.classList.add('hit');
    if (!this.current || !this.hits.includes(this.current)) {
      this.goTo(this.hits[Math.max(0, found.findIndex((i) => i >= from))]);
    }
    this.showCount();
    for (const step of this.stepButtons) step.disabled = this.hits.length === 0;
    for (const save of this.saveButtons) save.disabled = this.rows.length === 0;
    this.keepTabStop();
  }

  private showCount(): void {
    const count = this.current ? `${this.hits.indexOf(this.current) + 1} of ${this.hits.length}` : 'No hits';
    const shown = this.field.value.trim() === '' ? '' : count;
    // Setting the same text again may be read out again.
    if (this.count.textContent !== shown) this.count.textContent = shown;
  }

  private step(by: 1 | -1): void {
    if (!this.current) return;
    const { length } = this.hits;
    this.goTo(this.hits[(this.hits.indexOf(this.current) + by + length) % length]);
    this.showCount();
    this.scrollTo(this.current);
  }

  private goTo(row: HTMLElement | undefined): void {
    this.current?.classList.remove('current');
    row?.classList.add('current');
    this.current = row;
    if (row) this.moveTabStop(row.querySelector<HTMLElement>('button.time') ?? undefined);
  }

  /** To the middle. Not with `scrollIntoView`, which may scroll the page as well. */
  private scrollTo(row: HTMLElement): void {
    const { top, height } = row.getBoundingClientRect();
    this.list.scrollTop += top - this.list.getBoundingClientRect().top - (this.list.clientHeight - height) / 2;
  }

  private moveTabStop(time: HTMLElement | undefined): void {
    if (this.tabStop) this.tabStop.tabIndex = -1;
    if (time) time.tabIndex = 0;
    this.tabStop = time;
  }

  /** The newest time, when there is none or it is gone. */
  private keepTabStop(): void {
    if (this.tabStop?.isConnected) return;
    this.moveTabStop([...this.list.querySelectorAll<HTMLElement>('button.time')].at(-1));
  }

  private hasFocus(): boolean {
    return this.root.matches(':focus-within');
  }

  /** The page gets the keys when what had the focus is removed, so the list takes it. */
  private keepFocus(change: () => void): void {
    const hadFocus = this.hasFocus();
    change();
    this.keepTabStop();
    if (hadFocus && !this.hasFocus()) this.list.focus({ preventScroll: true });
  }

  private onKey(event: KeyboardEvent): void {
    // Enter also ends the writing of a Japanese or Chinese word.
    if (event.isComposing) return;
    const { target, key } = event;
    if (target === this.field && key === 'Enter') this.step(event.shiftKey ? -1 : 1);
    else if (target instanceof HTMLButtonElement && this.list.contains(target)) {
      const times = [...this.list.querySelectorAll<HTMLElement>('button.time')];
      const i = times.indexOf(target);
      const next = { ArrowUp: times[i - 1], ArrowDown: times[i + 1], Home: times[0], End: times.at(-1) }[key];
      if (!next) return;
      this.moveTabStop(next);
      next.focus({ preventScroll: true });
      this.scrollTo(next.parentElement!);
    } else return;
    event.preventDefault();
  }

  private save(extension: string, text: string, more = ''): void {
    const name = fileName(this.transcript.videos[this.video] ?? '', extension);
    saveFile(name, text);
    this.note.textContent = `The browser gets “${name}” to save.${more}`;
  }

  private saveText(): void {
    this.save('txt', toText(this.transcript));
  }

  private saveSubtitles(): void {
    const { text, leftOut } = toSrt(this.transcript, this.video);
    if (text === '') {
      this.note.textContent = 'No line of this video has a time, so there are no subtitles to save.';
      return;
    }
    const missing = leftOut === 1 ? ' 1 line has no time and is left out.' : ` ${leftOut} lines have no time and are left out.`;
    this.save('srt', text, leftOut > 0 ? missing : '');
  }
}

function largestVisibleVideo(): HTMLVideoElement | undefined {
  let best: HTMLVideoElement | undefined;
  let bestArea = MIN_VIDEO_AREA;
  for (const video of document.querySelectorAll('video')) {
    // Browsers also use a video element, without a picture, to play plain audio files.
    if (video.videoWidth === 0) continue;
    const rect = video.getBoundingClientRect();
    const width = Math.min(rect.right, innerWidth) - Math.max(rect.left, 0);
    const height = Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0);
    if (width > 0 && height > 0 && width * height > bestArea) {
      bestArea = width * height;
      best = video;
    }
  }
  return best;
}

/** Where the captions are placed. */
function areaOf(video: HTMLVideoElement | undefined): DOMRect {
  if (video && !document.fullscreenElement) return video.getBoundingClientRect();
  return new DOMRect(0, 0, innerWidth, innerHeight);
}

export class Overlay {
  private readonly host = document.createElement('div');
  private readonly bar = element('div', 'bar');
  private readonly phrases = element('div', 'phrases');
  private readonly preview = element('p', 'phrase');
  private readonly status = element('p', 'status');
  private readonly panel: TranscriptPanel | undefined;
  /** Set while captions have ended but the panel is still read. */
  private onPanelClosed: (() => void) | undefined;
  /** What had the focus when the panel was opened, and what had it in the page before that. */
  private openedFrom: HTMLElement | undefined;
  private pageFocus: HTMLElement | undefined;
  private readonly historyButton = element('button', 'history');
  private readonly siteStyle = document.createElement('style');
  private readonly listeners = new AbortController();
  private readonly observers: { disconnect(): void }[] = [];
  private readonly hideTimer = new HeldTimers();
  /** Why captions stopped. */
  private problem: string | undefined;
  private hint: string | undefined;
  private hintTimer: ReturnType<typeof setTimeout> | undefined;
  /** The later pages of a caption too long for the lines on screen. */
  private readonly pageTimers = new HeldTimers();
  /** Shows the end of a live caption whose later pages still wait. */
  private showLastPage: (() => void) | undefined;
  /** Who said the last finished phrase whose voice was recognised. */
  private speaker: number | undefined;
  /** The video whose own controls show because the pointer moved over it. */
  private pointedVideo: HTMLVideoElement | undefined;
  private pointerTimer: ReturnType<typeof setTimeout> | undefined;
  /** The page's own captions, hidden while there are these. */
  private readonly hiddenTracks = new Set<TextTrack>();

  constructor(
    private settings: Settings,
    private readonly adapter: SiteAdapter | undefined,
    /** Outlives this overlay, so that what was said can be read after a stop. Without it, there is no list. */
    transcript: Transcript | undefined,
  ) {
    this.panel = transcript && new TranscriptPanel(transcript, Math.max(0, transcript.videos.length - 1), settings, () => this.closePanel());
    this.host.popover = 'manual';
    this.host.style.cssText =
      'all: initial; position: fixed; inset: auto; margin: 0; padding: 0; border: 0; background: none; overflow: visible; pointer-events: none;';
    const styles = document.createElement('style');
    styles.textContent = STYLES;
    this.phrases.setAttribute('role', 'log');
    this.status.setAttribute('role', 'status');
    // Screen readers get each phrase once, when it is final.
    this.preview.ariaHidden = 'true';
    this.historyButton.type = 'button';
    this.historyButton.textContent = 'Earlier captions';
    this.historyButton.ariaExpanded = 'false';
    this.historyButton.hidden = !this.panel;
    this.bar.append(this.historyButton, this.phrases, this.status);
    this.host.attachShadow({ mode: 'open' }).append(styles, ...(this.panel ? [this.panel.root] : []), this.bar);

    this.hideSiteCaptions();
    document.documentElement.append(this.siteStyle, this.host);
    this.listen();
    this.applySettings(settings);
    this.setStatus(undefined);
    this.raise();
  }

  applySettings(settings: Settings): void {
    this.settings = settings;
    if (this.panel) this.panel.settings = settings;
    this.bar.style.setProperty('--text', settings.textColor);
    this.bar.style.setProperty('--background', withOpacity(settings.backgroundColor, settings.backgroundOpacity));
    this.bar.style.setProperty('--lines', String(settings.lines));
    this.bar.classList.toggle('outlined', !isDark(settings.textColor));
    this.trim();
    this.place();
  }

  /** `seconds` is how long the words will still be heard, when they are shown before that. */
  showCaption(caption: Caption, seconds = 0): void {
    const { text, parts } = caption;
    const isLive = seconds === 0;
    // How much of these words the viewer has read already.
    const readLength = isLive && this.preview.isConnected ? this.preview.textContent.length : 0;
    const speakers = parts.map(({ speaker }) => speaker);
    const marks = voiceMarks(speakers, this.speaker, this.settings);
    this.speaker = speakers.findLast((speaker) => speaker !== undefined) ?? this.speaker;
    const render = (from: number, to: number) => phraseOf(caption, marks, from, to);
    // A caption that does not fit would lose its first lines, which may be the words being sung, so it is shown in
    // pages, each when its words come.
    const visibleMs = Math.max(MIN_VISIBLE_MS, text.length * MS_PER_CHARACTER, seconds * 1000);
    const spokenMs = seconds > 0 ? seconds * 1000 : text.length * MS_PER_CHARACTER;
    this.finishPages();
    const pages = this.pagesOf(text, render);
    // With only the last page unread, the whole caption stays, and the bar shows its newest lines.
    const starts = readLength >= pages.at(-1)! ? [0] : pages.slice(Math.max(0, pages.findLastIndex((start) => start <= readLength)));
    let shown: HTMLElement | undefined;
    for (const [i, start] of starts.entries()) {
      const delayMs = ((start - starts[0]!) / text.length) * spokenMs;
      const show = () => {
        const page = render(start, starts[i + 1] ?? text.length);
        if (shown?.isConnected) shown.replaceWith(page);
        else this.display(page);
        shown = page;
        if (i === starts.length - 1) this.showLastPage = undefined;
        this.present(Math.max(MIN_VISIBLE_MS / 5, visibleMs - delayMs));
      };
      if (i === 0) show();
      else {
        this.pageTimers.run(show, delayMs);
        if (isLive) this.showLastPage = show;
      }
    }
    const behind = caption.latencyMs > BEHIND_MS;
    this.fillStatus(behind ? `Captions are ${Math.round(caption.latencyMs / 1000)} s behind` : undefined);
  }

  /** Shows the phrase being spoken. Words that may still change are dimmed. */
  showPreview({ text, stableLength, speaker }: Preview): void {
    this.finishPages();
    const tentative = element('span', 'tentative');
    tentative.textContent = text.slice(stableLength);
    const [mark] = voiceMarks([speaker ?? this.speaker], this.speaker, this.settings);
    this.preview.replaceChildren(mark!.dash + text.slice(0, stableLength), tentative);
    this.preview.style.color = mark!.color;
    if (!this.preview.isConnected) this.phrases.append(this.preview);
    this.present(MIN_VISIBLE_MS);
  }

  showSkipped(seconds: number): void {
    this.display(markerOf(gapText(seconds)));
    this.present(MIN_VISIBLE_MS);
  }

  /** Adds it to the list of what was said. */
  addLine(line: Line): void {
    this.panel?.add(line);
  }

  /** To be called when another video, or another title, is in the player. Without a player, no line can be jumped to. */
  showVideo(video: number, player: HTMLMediaElement | undefined): void {
    this.panel?.showVideo(video, player);
  }

  /** Lists what was said, ready to be searched. */
  openPanel(): void {
    if (!this.panel) return;
    if (!this.panel.isOpen) {
      const focused = this.host.shadowRoot!.activeElement;
      this.openedFrom = focused instanceof HTMLElement ? focused : undefined;
      this.panel.open();
      this.historyButton.ariaExpanded = 'true';
      this.place();
    }
    this.panel.start();
  }

  get isPanelOpen(): boolean {
    return this.panel?.isOpen === true;
  }

  /** Captions have ended, so all but the panel leaves the page. Closing the panel then removes this overlay. */
  rest(onPanelClosed: () => void): void {
    this.onPanelClosed = onPanelClosed;
    this.clear();
    this.siteStyle.textContent = '';
  }

  /** Captions go on, also after a rest. */
  resume(): void {
    if (!this.onPanelClosed) return;
    this.onPanelClosed = undefined;
    this.hideSiteCaptions();
  }

  /** While the video is paused, the words on screen stay. New ones are still shown, and stay too. */
  hold(paused: boolean): void {
    // The pages first: one that is due together with the end of the page before it then takes its place.
    this.pageTimers.hold(paused);
    this.hideTimer.hold(paused);
  }

  setStatus(text: string | undefined): void {
    this.problem = undefined;
    this.fillStatus(text);
  }

  /** Stays until the next `setStatus`, also while the last captions still come. */
  showProblem(message: string): void {
    this.problem = message;
    this.fillStatus(undefined);
  }

  /** Takes the place of an empty status long enough to be read, also while captions come and go. */
  showHint(text: string): void {
    clearTimeout(this.hintTimer);
    this.hint = text;
    this.fillStatus(undefined);
    this.hintTimer = setTimeout(() => {
      this.hint = undefined;
      this.fillStatus(undefined);
    }, HINT_VISIBLE_MS);
  }

  remove(): void {
    this.clear();
    clearTimeout(this.pointerTimer);
    this.listeners.abort();
    for (const observer of this.observers) observer.disconnect();
    this.siteStyle.remove();
    this.host.remove();
  }

  /** Takes away the captions and the status, and gives the page its own captions back. */
  private clear(): void {
    this.hideTimer.clear();
    this.pageTimers.clear();
    this.showLastPage = undefined;
    this.phrases.replaceChildren();
    clearTimeout(this.hintTimer);
    this.hint = undefined;
    this.setStatus(undefined);
    this.showTracks();
  }

  private hideSiteCaptions(): void {
    this.siteStyle.textContent = this.adapter?.css ?? '';
  }

  private fillStatus(text: string | undefined): void {
    const shown = this.problem ?? text ?? this.hint;
    this.status.textContent = shown ?? '';
    this.status.hidden = shown === undefined;
    this.updateVisibility();
  }

  /** The next words are here, so the end of a live caption is shown now. What was read ahead is only dropped. */
  private finishPages(): void {
    this.pageTimers.clear();
    this.showLastPage?.();
  }

  /** Where the pages of a caption start. One page when it fits in the lines on screen. */
  private pagesOf(text: string, render: (from: number, to: number) => HTMLElement): number[] {
    this.place();
    const hidden = this.bar.hidden;
    this.bar.hidden = false;
    const room = Number.parseFloat(getComputedStyle(this.phrases).lineHeight) * this.settings.lines + 1;
    const fits = (from: number, to: number) => {
      const probe = render(from, to);
      probe.style.visibility = 'hidden';
      this.phrases.append(probe);
      const height = probe.offsetHeight;
      probe.remove();
      return height <= room;
    };
    try {
      return Number.isFinite(room) ? pageStarts(text, fits) : [0];
    } finally {
      this.bar.hidden = hidden;
    }
  }

  private closePanel(): void {
    this.panel!.root.hidden = true;
    this.historyButton.ariaExpanded = 'false';
    // The captions may have left meanwhile, and the button with them.
    const back = this.openedFrom?.checkVisibility() ? this.openedFrom : this.pageFocus;
    back?.focus({ preventScroll: true });
    this.openedFrom = undefined;
    if (!this.onPanelClosed) return;
    this.remove();
    this.onPanelClosed();
  }

  private display(phrase: HTMLElement): void {
    this.preview.remove();
    this.phrases.append(phrase);
  }

  private present(visibleMs: number): void {
    this.hideTracks();
    this.trim();
    this.updateVisibility();
    this.place();
    this.hideTimer.clear();
    this.hideTimer.run(() => {
      this.phrases.replaceChildren();
      this.updateVisibility();
    }, visibleMs);
  }

  /** Only once there are captions to take their place, and again for each, because the next video brings its own. */
  private hideTracks(): void {
    for (const video of document.querySelectorAll('video')) {
      for (const track of video.textTracks) {
        if (track.mode !== 'showing' || (track.kind !== 'captions' && track.kind !== 'subtitles')) continue;
        track.mode = 'hidden';
        this.hiddenTracks.add(track);
      }
    }
  }

  /** Gives the page its own captions back. One that the viewer turned off meanwhile stays off. */
  showTracks(): void {
    for (const track of this.hiddenTracks) if (track.mode === 'hidden') track.mode = 'showing';
    this.hiddenTracks.clear();
  }

  /** Every phrase takes at least one line, so older ones than this cannot be visible. */
  private trim(): void {
    while (this.phrases.childElementCount > this.settings.lines) this.phrases.firstElementChild!.remove();
  }

  private updateVisibility(): void {
    this.bar.hidden = this.phrases.childElementCount === 0 && this.status.hidden;
  }

  /** The browser draws a fullscreen element above popovers opened before it, so the popover is reopened. */
  private raise(): void {
    const focused = this.host.shadowRoot!.activeElement;
    const list = this.panel?.list;
    const scrollTop = list?.scrollTop ?? 0;
    if (this.host.matches(':popover-open')) this.host.hidePopover();
    this.host.showPopover();
    this.place();
    if (list) list.scrollTop = scrollTop;
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  }

  /** How far the captions move up for the browser's own controls, which also stay while the video is paused. */
  private liftFor(video: HTMLVideoElement | undefined): number {
    const { x, y } = this.settings.offset;
    if (this.adapter || !video?.controls || x !== 0 || y !== 0) return 0;
    return video.paused || video === this.pointedVideo ? CONTROLS_PX : 0;
  }

  private place(): void {
    const video = largestVisibleVideo();
    const anchor = areaOf(video);
    const { offset, textSize } = this.settings;
    const width = Math.min(anchor.width * 0.9, 1400);
    const inset = Math.max(anchor.height * 0.05, (this.adapter?.controlsHeight() ?? 0) + 12);
    const left = anchor.left + (anchor.width - width) / 2 + offset.x * anchor.width;
    const bottom = innerHeight - anchor.bottom + inset + this.liftFor(video) - offset.y * anchor.height;
    this.host.style.width = `${width}px`;
    this.host.style.left = `${Math.min(Math.max(left, 40 - width), innerWidth - 40)}px`;
    this.host.style.bottom = `${Math.min(Math.max(bottom, 4), innerHeight - 60)}px`;
    const size = captionSize(anchor, video, textSize);
    this.bar.style.setProperty('--size', `${size}px`);
    if (this.panel?.isOpen) this.placePanel(this.panel, size);
  }

  /** Above the captions at their highest, so that it stays where it is while they change. Below them if there is more room. */
  private placePanel({ root }: TranscriptPanel, size: number): void {
    const { style } = root;
    const host = this.host.getBoundingClientRect();
    const highest = size * (LINE_HEIGHT * this.settings.lines + BAR_PADDING);
    const captionsTop = host.bottom - Math.max(highest, this.bar.offsetHeight) - HISTORY_BUTTON_PX;
    const above = captionsTop - 2 * PANEL_GAP_PX;
    const below = innerHeight - host.bottom - 2 * PANEL_GAP_PX;
    const isAbove = above >= Math.min(PANEL_HEIGHT_PX, below);
    const width = Math.min(Math.max(host.width, MIN_PANEL_WIDTH_PX), PANEL_WIDTH_PX, innerWidth - 2 * PANEL_GAP_PX);
    const left = host.left + (host.width - width) / 2;
    style.width = `${width}px`;
    style.left = `${Math.min(Math.max(left, PANEL_GAP_PX), innerWidth - width - PANEL_GAP_PX)}px`;
    const beside = isAbove ? above : below;
    const fits = beside >= MIN_PANEL_HEIGHT_PX;
    style.maxHeight = `${Math.min(PANEL_HEIGHT_PX, fits ? beside : innerHeight - 2 * PANEL_GAP_PX)}px`;
    style.top = fits && isAbove ? '' : `${fits ? host.bottom + PANEL_GAP_PX : PANEL_GAP_PX}px`;
    style.bottom = fits && isAbove ? `${innerHeight - captionsTop + PANEL_GAP_PX}px` : '';
  }

  private followPointer({ target }: Event): void {
    if (!(target instanceof HTMLVideoElement) || !target.controls) return;
    clearTimeout(this.pointerTimer);
    this.pointerTimer = setTimeout(() => {
      this.pointedVideo = undefined;
      this.place();
    }, CONTROLS_VISIBLE_MS);
    if (target === this.pointedVideo) return;
    this.pointedVideo = target;
    this.place();
  }

  private listen(): void {
    const { signal } = this.listeners;
    const place = () => this.place();
    document.addEventListener('fullscreenchange', () => this.raise(), { signal });
    addEventListener('resize', place, { signal });
    addEventListener('scroll', place, { signal, passive: true, capture: true });
    // Nothing tells when the button to skip an advert comes, some seconds into it.
    if (this.adapter) document.addEventListener('timeupdate', place, { signal, capture: true });
    else {
      document.addEventListener('pointermove', (event) => this.followPointer(event), { signal, passive: true, capture: true });
      for (const type of ['play', 'pause'] as const) document.addEventListener(type, place, { signal, capture: true });
    }

    const sizes = new ResizeObserver(place);
    for (const video of document.querySelectorAll('video')) sizes.observe(video);
    this.observers.push(sizes);
    const player = this.adapter && document.querySelector(this.adapter.player);
    if (player) {
      const classes = new MutationObserver(place);
      classes.observe(player, { attributes: true, attributeFilter: ['class'] });
      this.observers.push(classes);
    }

    this.historyButton.addEventListener('click', () => (this.isPanelOpen ? this.closePanel() : this.openPanel()));
    this.host.addEventListener('focusin', ({ relatedTarget }) => {
      if (relatedTarget instanceof HTMLElement) this.pageFocus = relatedTarget;
    });
    this.host.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || event.isComposing || !this.isPanelOpen) return;
      event.preventDefault();
      this.closePanel();
    });
    this.bar.addEventListener('pointerdown', (event) => this.drag(event));
    this.bar.addEventListener('dblclick', () => this.move({ x: 0, y: 0 }));
    // Keep clicks on the captions from pausing the video underneath, and what is typed from being a shortcut of the page.
    for (const type of ['click', 'dblclick', 'pointerdown', 'mousedown', 'keydown', 'keyup', 'keypress'] as const) {
      this.host.addEventListener(type, (event) => event.stopPropagation());
    }
  }

  private drag(start: PointerEvent): void {
    if (start.target === this.historyButton) return;
    const video = largestVisibleVideo();
    const anchor = areaOf(video);
    const { offset } = this.settings;
    // Dragged captions are not moved up for controls, so the drag starts from where they are now.
    const startY = offset.y - this.liftFor(video) / anchor.height;
    const moved = new AbortController();
    this.bar.setPointerCapture(start.pointerId);
    this.bar.addEventListener(
      'pointermove',
      (event) => {
        const x = offset.x + (event.clientX - start.clientX) / anchor.width;
        const y = startY + (event.clientY - start.clientY) / anchor.height;
        this.settings = { ...this.settings, offset: { x, y } };
        this.place();
      },
      { signal: moved.signal },
    );
    const finish = () => {
      moved.abort();
      if (this.settings.offset !== offset) this.move(this.settings.offset);
    };
    for (const type of ['pointerup', 'pointercancel'] as const) {
      this.bar.addEventListener(type, finish, { signal: moved.signal });
    }
  }

  private move(offset: Settings['offset']): void {
    this.settings = { ...this.settings, offset };
    this.place();
    void saveSettings({ offset });
  }
}
