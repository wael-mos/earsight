import type { SoundDelay } from './delay-line.ts';
import type { ModelName } from './models.ts';
import type { PlayerRank, PlayerState } from './player-state.ts';
import type { SaidLine } from './transcript.ts';

export interface EngineSettings {
  model: ModelName;
  /** Whisper language code, or undefined for automatic detection. */
  language?: string;
}

export type EngineCommand =
  | { target: 'engine'; type: 'start'; streamId: string; tabId: number; settings: EngineSettings; silent: boolean }
  /** Whether the sound of the tab is kept from the speakers from now on. */
  | { target: 'engine'; type: 'silent'; silent: boolean }
  | AheadCommand
  /**
   * The page's player plays music protected by DRM, which cannot be read ahead. It runs fast until it is ahead of what
   * is heard. `at` is when the player changed, in epoch milliseconds.
   */
  | { target: 'engine'; type: 'sound-delay'; state: SoundDelay; fast: boolean; at: number }
  /** How fast the player runs that is heard. Not sent for the fast start of protected music, which is heard at normal speed. */
  | { target: 'engine'; type: 'speed'; speed: number }
  | { target: 'engine'; type: 'redetect' }
  | { target: 'engine'; type: 'stop' };

/** A piece of a video's sound that the page has downloaded, in WebM, MP4, ADTS AAC or MP3, with its bytes in Base64. */
export interface AheadSound {
  /** Which video this belongs to. */
  stream: string;
  init: string;
  bytes: string;
  startSeconds: number;
  rank: PlayerRank;
  /** Whether it follows the piece sent before it. */
  continues: boolean;
  /** The piece before this one in the video, if it is known and was not just sent. */
  before?: { bytes: string; startSeconds: number } | undefined;
}

/** Every frame of the page sends its own, so each names the stream it is about. */
export type AheadCommand =
  | ({ target: 'engine'; type: 'ahead-sound' } & AheadSound)
  /** Nothing follows the last piece. */
  | { target: 'engine'; type: 'ahead-end'; stream: string }
  /** The player started, stopped, or was muted or unmuted after its sound was sent. */
  | { target: 'engine'; type: 'ahead-player'; stream: string; rank: PlayerRank }
  /** The sound being played could not be read ahead in time, or its player is gone. */
  | { target: 'engine'; type: 'ahead-pause'; stream: string };

/** A part of a plain sound file, with its bytes in Base64. */
export interface FilePart {
  bytes: string;
  /** Whether the file ends here. */
  isLast: boolean;
  /** The content type, empty when the server gives none. */
  type: string;
  /** Where the file was found, after any redirects. */
  address: string;
}

export type FileReply = { ok: true; part: FilePart } | { ok: false; message: string };

/** What a frame tells the page around it, through the service worker. */
export type FrameReport =
  /** What its players do, because the captions of the page follow them. */
  | { type: 'players'; state: PlayerState }
  /** A line it has shown, for the list in the page. `video` and `title` are of its video, known only in this frame. */
  | { type: 'line'; line: SaidLine; video: string; title: string };

export type BackgroundCommand =
  | { target: 'background'; type: 'start'; tabId: number }
  | { target: 'background'; type: 'redetect' }
  | { target: 'background'; type: 'stop' }
  /** From a frame that has just loaded, which may hold a player. */
  | { target: 'background'; type: 'frame' }
  | ({ target: 'background' } & FrameReport)
  /** Asks for a part of a plain sound file that the page plays. Answered with a `FileReply`. */
  | { target: 'background'; type: 'read-file'; url: string; start: number; length: number };

/** A stretch of a caption said by one person. */
export interface CaptionPart {
  /** Its first character's position in the text. */
  start: number;
  /** Which voice this is, counted from 0 in the order they first spoke. Undefined when unsure. */
  speaker: number | undefined;
}

export interface Caption {
  text: string;
  uncertain: boolean;
  language: string;
  /** Never empty. The first part starts at 0. */
  parts: CaptionPart[];
  startSeconds: number;
  durationSeconds: number;
  /** From the end of the phrase being detected to the caption being ready. */
  latencyMs: number;
  /** When the page's player played its beginning, in epoch milliseconds. Unknown when read ahead or played late. */
  startedAt?: number;
}

/** The words heard so far in the phrase being spoken. */
export interface Preview {
  text: string;
  /** How many leading characters also appeared in the previous preview. */
  stableLength: number;
  /** As in `CaptionPart`, also undefined while the voice is new. */
  speaker: number | undefined;
  /** Age of the newest audio behind this text. */
  latencyMs: number;
}

export type EngineEvent =
  | { target: 'ui'; type: 'downloading'; loadedBytes: number; totalBytes: number }
  | { target: 'ui'; type: 'loading' }
  | { target: 'ui'; type: 'listening' }
  | { target: 'ui'; type: 'preview'; preview: Preview }
  | { target: 'ui'; type: 'caption'; caption: Caption }
  /** An event to show when the video gets there. */
  | {
      target: 'ui';
      type: 'upcoming';
      stream: string;
      startSeconds: number;
      endSeconds: number;
      event: Extract<EngineEvent, { type: 'caption' | 'skipped' }>;
      /** Replaces the line with the same start and end, or adds it if its first version was not sent. Only if it has not begun. */
      improved?: true;
    }
  /** Another player is captioned instead, so what was sent of this one is not. `rank` is as last told. */
  | { target: 'ui'; type: 'ahead-refused'; stream: string; rank: PlayerRank }
  | { target: 'ui'; type: 'language'; language: string }
  | { target: 'ui'; type: 'skipped'; seconds: number }
  | { target: 'ui'; type: 'stopped' }
  | { target: 'ui'; type: 'error'; message: string };

export interface OverlayMessage {
  target: 'overlay';
  event: EngineEvent;
}

export type PageCommand =
  | ({ target: 'page'; frameId: number } & FrameReport)
  /** From the popup: whether anything was said in this page. Answered with a boolean. */
  | { target: 'page'; type: 'has-lines' }
  /** From the popup: opens the list of what was said. */
  | { target: 'page'; type: 'read-lines' };

export type Message = EngineCommand | BackgroundCommand | EngineEvent | OverlayMessage | PageCommand;

export type Reply = { ok: true } | { ok: false; message: string };

export interface SpeechSegment {
  /** 16 kHz mono. */
  samples: Float32Array;
  startSeconds: number;
  durationSeconds: number;
  capped: boolean;
  /** Found only by the shorter wait for the second voice detector. Often a sample or chop, so shown only when its caption is sure. */
  weak?: true;
  /** The last 11 s of sound, ending with this phrase. Only set when music covers the voice and must be removed. */
  withMusic?: Float32Array;
  /** When the last of this audio had been heard and scored, in epoch milliseconds. */
  detectedAt: number;
}

export type VoiceWorkerCommand =
  | { type: 'reset' }
  | { type: 'identify'; samples: Float32Array; startSeconds: number }
  | { type: 'recognise'; samples: Float32Array };

export interface VoiceTurn {
  /** Counted from the start of the phrase. The first turn starts at 0. */
  startSeconds: number;
  speaker: number | undefined;
}

export interface VoiceWorkerReply {
  /** Empty when nothing could be recognised. */
  turns: VoiceTurn[];
}

export type SeparationCommand =
  | { type: 'load' }
  /** Asks for the voice in the last `length` samples. */
  | { type: 'separate'; withMusic: Float32Array; length: number };

export interface SeparationReply {
  /** 16 kHz mono. Undefined while the model is not ready. */
  voice: Float32Array | undefined;
}

export type SpeechWorkerCommand =
  /** Without a port, the sound comes with `hear`, as fast as it can be listened to. */
  | { type: 'start'; audio?: MessagePort; sampleRate: number }
  | { type: 'hear'; left: Float32Array; right: Float32Array }
  /** Drops what has not been listened to yet. */
  | { type: 'abandon' }
  | { type: 'stop' };

export type SpeechWorkerEvent =
  | { type: 'speech'; segment: SpeechSegment }
  | { type: 'preview'; segment: SpeechSegment }
  | { type: 'skipped'; seconds: number }
  | { type: 'abandoned' }
  | { type: 'stopped' }
  | { type: 'error'; message: string };

export const epochNow = () => performance.timeOrigin + performance.now();

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
