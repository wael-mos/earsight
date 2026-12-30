import { epochNow } from './messages.ts';
import type { CaptionPart, EngineEvent } from './messages.ts';

const MAX_LINES = 5_000;
const SAME_TIME_SECONDS = 0.2;
const MAX_NAME_LENGTH = 80;
const REMEMBERED_MS = 60_000;
const DASH = '- ';

export interface Line {
  /** The number that `startVideo` gave its video. */
  video: number;
  /** Where it starts and ends, in seconds of the video. Undefined when not known. */
  at?: number;
  end?: number;
  /** Labels and gaps without their brackets. */
  text: string;
  kind: 'words' | 'sound' | 'gap';
  uncertain: boolean;
  /** As in `Caption`. Not used for labels and gaps. */
  parts: CaptionPart[];
  /** The time of day it was said, in epoch milliseconds. */
  clock: number;
}

/** A line whose video has no number yet. */
export type SaidLine = Omit<Line, 'video'>;

export const gapText = (seconds: number): string => `${Math.max(1, Math.round(seconds))} s not captioned`;

export function lineOf(
  event: Extract<EngineEvent, { type: 'caption' | 'skipped' }>,
  place: Pick<Line, 'at' | 'end' | 'clock'>,
): SaidLine {
  if (event.type === 'skipped') return { ...place, text: gapText(event.seconds), kind: 'gap', uncertain: false, parts: [] };
  const { text, uncertain, parts } = event.caption;
  return { ...place, text, kind: 'words', uncertain, parts };
}

/** Upper case, because it makes one letter of ı and i, and of ς and σ. */
const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toUpperCase();

/** What was said in the videos of a page. */
export class Transcript {
  /** In the order they came. */
  readonly lines: Line[] = [];
  /** The title of each video, by its number. */
  readonly videos: string[] = [];
  private readonly keys: string[] = [];

  /** Gives the number of the video. One that is known keeps its number and takes the new title. */
  startVideo(key: string, title: string): number {
    const known = this.keys.indexOf(key);
    const video = known < 0 ? this.keys.push(key) - 1 : known;
    this.videos[video] = title;
    return video;
  }

  /** Returns where the line stands now, which is the place of the old one when it was shown before. */
  add(line: Line): number {
    const { at } = line;
    // After a skip back, the same lines are shown again.
    const shown =
      at === undefined
        ? -1
        : this.lines.findLastIndex(
            (old) =>
              old.at !== undefined &&
              Math.abs(old.at - at) <= SAME_TIME_SECONDS &&
              old.video === line.video &&
              old.kind === line.kind &&
              old.text === line.text,
          );
    if (shown >= 0) {
      this.lines[shown] = line;
      return shown;
    }
    this.lines.push(line);
    if (this.lines.length > MAX_LINES) this.lines.shift();
    return this.lines.length - 1;
  }

  /** The indexes of the lines that contain the query, without regard to case and accents. */
  search(query: string): number[] {
    const wanted = fold(query.trim());
    if (wanted === '') return [];
    return this.lines.flatMap(({ text }, i) => (fold(text).includes(wanted) ? [i] : []));
  }
}

const oneLine = (text: string): string => text.trim().replace(/\s+/g, ' ');

/** The words of each person in a line. */
const partsOf = ({ text, parts }: Line): { words: string; speaker: number | undefined }[] =>
  parts
    .map(({ start, speaker }, i) => ({ words: oneLine(text.slice(start, parts[i + 1]?.start)), speaker }))
    .filter(({ words }) => words !== '');

const withDoubt = (text: string, { uncertain }: Line): string => (uncertain ? `${text} (?)` : text);

const twoDigits = (value: number): string => String(value).padStart(2, '0');

function videoTime(seconds: number): string {
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor(whole / 60) % 60;
  const rest = twoDigits(whole % 60);
  return hours > 0 ? `${hours}:${twoDigits(minutes)}:${rest}` : `${minutes}:${rest}`;
}

/** In parentheses, so that it is not taken for a time of the video. */
function timeOfDay(clock: number): string {
  const date = new Date(clock);
  return `(${[date.getHours(), date.getMinutes(), date.getSeconds()].map(twoDigits).join(':')})`;
}

export const timeLabel = ({ at, clock }: Line): string => (at === undefined ? timeOfDay(clock) : videoTime(at));

/** All videos, one after the other, each with its lines in the order they came. */
export function toText({ lines, videos }: Transcript): string {
  const sections = videos.flatMap((title, video) => {
    let before: number | undefined;
    const written = lines
      .filter((line) => line.video === video)
      .map((line) => {
        const time = timeLabel(line);
        if (line.kind !== 'words') return `${time} ${withDoubt(`[${oneLine(line.text)}]`, line)}`;
        const words = partsOf(line).map(({ words, speaker }, i) => {
          const changed = i > 0 || (speaker !== undefined && before !== undefined && speaker !== before);
          before = speaker ?? before;
          return (changed ? DASH : '') + words;
        });
        return `${time} ${withDoubt(words.join(' '), line)}`;
      });
    return written.length > 0 ? [[oneLine(title), '', ...written, ''].join('\n')] : [];
  });
  return sections.join('\n');
}

function srtTime(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const clock = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(twoDigits).join(':');
  return `${clock},${String(ms % 1000).padStart(3, '0')}`;
}

function srtText(line: Line): string {
  if (line.kind !== 'words') return withDoubt(`[${oneLine(line.text)}]`, line);
  const parts = partsOf(line);
  return withDoubt(parts.map(({ words }) => (parts.length > 1 ? DASH : '') + words).join('\n'), line);
}

/** The lines of one video as subtitles. `leftOut` counts those whose time in the video is not known. */
export function toSrt({ lines }: Transcript, video: number): { text: string; leftOut: number } {
  const ofVideo = lines.filter((line) => line.video === video);
  const timed = ofVideo.flatMap((line) =>
    line.at === undefined || line.end === undefined
      ? []
      : [{ startMs: Math.round(line.at * 1000), endMs: Math.round(line.end * 1000), text: srtText(line) }],
  );
  const cues: typeof timed = [];
  for (const cue of timed.sort((a, b) => a.startMs - b.startMs)) {
    const last = cues.at(-1);
    if (last?.startMs === cue.startMs) {
      // Ending at the next start, the first of the two would never be seen.
      last.text += `\n${cue.text}`;
      last.endMs = Math.max(last.endMs, cue.endMs);
      continue;
    }
    if (last) last.endMs = Math.min(last.endMs, cue.startMs);
    cues.push(cue);
  }
  const text = cues
    .map((cue, i) => `${i + 1}\n${srtTime(cue.startMs)} --> ${srtTime(cue.endMs)}\n${cue.text}\n`)
    .join('\n');
  return { text, leftOut: ofVideo.length - timed.length };
}

/** A file name made of the title. The marks belong to the letters of scripts such as Hindi. */
export function fileName(title: string, extension: string): string {
  const allowed = title
    .normalize('NFC')
    .replace(/\p{Pd}/gu, '-')
    .replace(/\s+/g, ' ')
    .replace(/[^\p{L}\p{M}\p{N} -]/gu, '')
    .replace(/ +/g, ' ')
    .replace(/^[ -]+/, '');
  const name = [...allowed].slice(0, MAX_NAME_LENGTH).join('').replace(/[ -]+$/, '');
  return `${name || 'captions'}.${extension}`;
}

interface Note {
  clock: number;
  video: number;
  time: number;
  rate: number;
  heard: boolean;
}

/** Remembers what the heard player did in the last minute, because a line is finished some time after it was said. */
export class PlayerLog {
  private notes: Note[] = [];

  /** To be called on each change, also on a jump. `clock` is in epoch milliseconds. */
  note(clock: number, video: number, time: number, rate: number, heard: boolean): void {
    this.notes.push({ clock, video, time, rate, heard });
    // The last one from before that minute still says where it began.
    const first = this.notes.findLastIndex((note) => note.clock <= clock - REMEMBERED_MS);
    if (first > 0) this.notes.splice(0, first);
  }

  /** Where in which video a phrase was said. Undefined when no player was heard then, or when it began over a minute ago. */
  spanOf(clock: number, seconds: number, now = epochNow()): { video: number; at: number; end: number } | undefined {
    if (now - clock > REMEMBERED_MS) return undefined;
    const until = clock + seconds * 1000;
    const before = this.notes.findLast((note) => note.clock <= clock);
    // The sound of a phrase begins a little before its words, so the player may have started within it.
    const note = before?.heard ? before : this.notes.find((note) => note.heard && note.clock > clock && note.clock < until);
    if (!note) return undefined;
    const from = Math.max(clock, note.clock);
    const at = note.time + ((from - note.clock) / 1000) * note.rate;
    return { video: note.video, at, end: at + ((until - from) / 1000) * note.rate };
  }
}
