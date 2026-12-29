import { pageStarts } from './caption-pages.ts';
import { HeldTimers } from './held-timers.ts';
import type { Caption, Preview } from './messages.ts';
import { captionSize } from './overlay-layout.ts';
import { saveSettings, type Settings } from './settings.ts';
import type { SiteAdapter } from './site-adapters.ts';

const HISTORY_LIMIT = 200;
const BEHIND_MS = 3_000;
const HINT_VISIBLE_MS = 12_000;
const MIN_VISIBLE_MS = 5_000;
const MS_PER_CHARACTER = 70;
const MIN_VIDEO_AREA = 200 * 110;
/** The browser's own controls: how far captions move up for them, and how long they stay after the pointer moved. */
const CONTROLS_PX = 48;
const CONTROLS_VISIBLE_MS = 3_000;
const DASH = '– ';
// The first voice has the viewer's own text colour. These are light, so they only suit dark backgrounds.
const OTHER_VOICE_COLORS = ['#ffe45c', '#7fe0ff', '#9bf29b', '#ffb3dc', '#ffc58a', '#c0adff', '#ff9482'];

const STYLES = `
  :host { color-scheme: dark; }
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
  .bar[hidden], .panel[hidden], .status[hidden] { display: none; }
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
  .panel {
    margin: 0 auto 2.4em; padding: 12px 16px; max-height: 40vh; max-width: 640px; overflow-y: auto; box-sizing: border-box;
    border-radius: 8px; background: #000e; color: #fff; pointer-events: auto; font: 400 16px/1.5 system-ui, sans-serif;
    user-select: text;
  }
  .panel p { margin: 0 0 .5em; }
`;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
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
  private readonly panel = element('div', 'panel');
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
  ) {
    this.host.popover = 'manual';
    this.host.style.cssText =
      'all: initial; position: fixed; inset: auto; margin: 0; padding: 0; border: 0; background: none; overflow: visible; pointer-events: none;';
    const styles = document.createElement('style');
    styles.textContent = STYLES;
    this.phrases.setAttribute('role', 'log');
    this.status.setAttribute('role', 'status');
    // Screen readers get each phrase once, when it is final.
    this.preview.ariaHidden = 'true';
    this.panel.hidden = true;
    this.panel.tabIndex = 0;
    this.historyButton.type = 'button';
    this.historyButton.textContent = 'Earlier captions';
    this.historyButton.ariaExpanded = 'false';
    this.bar.append(this.historyButton, this.phrases, this.status);
    this.host.attachShadow({ mode: 'open' }).append(styles, this.panel, this.bar);

    this.siteStyle.textContent = adapter?.css ?? '';
    document.documentElement.append(this.siteStyle, this.host);
    this.listen();
    this.applySettings(settings);
    this.setStatus(undefined);
    this.raise();
  }

  applySettings(settings: Settings): void {
    this.settings = settings;
    this.bar.style.setProperty('--text', settings.textColor);
    this.bar.style.setProperty('--background', withOpacity(settings.backgroundColor, settings.backgroundOpacity));
    this.bar.style.setProperty('--lines', String(settings.lines));
    this.bar.classList.toggle('outlined', !isDark(settings.textColor));
    this.trim();
    this.place();
  }

  /** `seconds` is how long the words will still be heard, when they are shown before that. */
  showCaption(caption: Caption, seconds = 0): void {
    const { text } = caption;
    const isLive = seconds === 0;
    // How much of these words the viewer has read already.
    const readLength = isLive && this.preview.isConnected ? this.preview.textContent.length : 0;
    const speakers = caption.parts.map(({ speaker }) => speaker);
    const marks = voiceMarks(speakers, this.speaker, this.settings);
    this.speaker = speakers.findLast((speaker) => speaker !== undefined) ?? this.speaker;
    const parts = caption.parts.map(({ start }, i) => ({
      start,
      end: caption.parts[i + 1]?.start ?? text.length,
      ...marks[i]!,
    }));
    const render = (from: number, to: number) => {
      const phrase = element('p', caption.uncertain ? 'phrase uncertain' : 'phrase');
      for (const { start, end, dash, color } of parts) {
        const words = text.slice(Math.max(from, start), Math.min(to, end));
        if (words.trim() === '') continue;
        const part = element('span', 'part');
        part.textContent = (start >= from ? dash : '') + words;
        part.style.color = color;
        phrase.append(part);
      }
      if (caption.uncertain) phrase.ariaLabel = `Uncertain: ${text.slice(from, to)}`;
      return phrase;
    };
    this.remember(render(0, text.length));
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
    const marker = element('p', 'phrase skipped');
    marker.textContent = `[${Math.max(1, Math.round(seconds))} s not captioned]`;
    this.remember(marker);
    this.display(marker);
    this.present(MIN_VISIBLE_MS);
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
    this.hideTimer.clear();
    clearTimeout(this.hintTimer);
    this.pageTimers.clear();
    clearTimeout(this.pointerTimer);
    this.showTracks();
    this.listeners.abort();
    for (const observer of this.observers) observer.disconnect();
    this.siteStyle.remove();
    this.host.remove();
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

  private remember(phrase: HTMLElement): void {
    const atEnd = this.panel.scrollTop + this.panel.clientHeight >= this.panel.scrollHeight - 8;
    this.panel.append(phrase.cloneNode(true));
    while (this.panel.childElementCount > HISTORY_LIMIT) this.panel.firstElementChild!.remove();
    if (atEnd) this.panel.scrollTop = this.panel.scrollHeight;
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
    this.bar.hidden = this.phrases.childElementCount === 0 && this.status.hidden && this.panel.hidden;
  }

  /** The browser draws a fullscreen element above popovers opened before it, so the popover is reopened. */
  private raise(): void {
    if (this.host.matches(':popover-open')) this.host.hidePopover();
    this.host.showPopover();
    this.place();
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
    this.bar.style.setProperty('--size', `${captionSize(anchor, video, textSize)}px`);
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
    if (!this.adapter) {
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

    this.historyButton.addEventListener('click', () => {
      this.panel.hidden = !this.panel.hidden;
      this.historyButton.ariaExpanded = String(!this.panel.hidden);
      this.panel.scrollTop = this.panel.scrollHeight;
      this.updateVisibility();
    });
    this.bar.addEventListener('pointerdown', (event) => this.drag(event));
    this.bar.addEventListener('dblclick', () => this.move({ x: 0, y: 0 }));
    // Keep clicks on the captions from pausing the video underneath.
    for (const type of ['click', 'dblclick', 'pointerdown', 'mousedown', 'keydown'] as const) {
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
