import type { SoundDelay } from './delay-line.ts';
import type { ModelName } from './models.ts';

export interface EngineSettings {
  model: ModelName;
  /** Whisper language code, or undefined for automatic detection. */
  language?: string;
}

export type EngineCommand =
  | { target: 'engine'; type: 'start'; streamId: string; tabId: number; settings: EngineSettings }
  | AheadCommand
  /** The page's player plays sound protected by DRM, which cannot be read ahead, so it is played late instead. */
  | { target: 'engine'; type: 'sound-delay'; state: SoundDelay }
  | { target: 'engine'; type: 'redetect' }
  | { target: 'engine'; type: 'stop' };

/** A piece of a video's sound that the page has downloaded, in WebM, with its bytes in Base64. */
export interface AheadSound {
  /** Which video this belongs to. */
  stream: string;
  init: string;
  bytes: string;
  startSeconds: number;
  /** Whether it follows the piece sent before it. */
  continues: boolean;
  /** The piece before this one in the video, if it is known and was not just sent. */
  before?: { bytes: string; startSeconds: number } | undefined;
}

export type AheadCommand =
  | ({ target: 'engine'; type: 'ahead-sound' } & AheadSound)
  /** Nothing follows the last piece. */
  | { target: 'engine'; type: 'ahead-end' }
  /** The sound being played could not be read ahead. */
  | { target: 'engine'; type: 'ahead-pause' };

/** Over the `ahead-file` port, after the page asked for a plain sound file by its address. */
export type FileSound =
  | { piece: { init: string; bytes: string; startSeconds: number; endSeconds: number } }
  | { end: true }
  | { error: string };

export type BackgroundCommand =
  | { target: 'background'; type: 'start'; tabId: number }
  | { target: 'background'; type: 'redetect' }
  | { target: 'background'; type: 'stop' }
  /** From a frame that has just loaded, which may hold a player. */
  | { target: 'background'; type: 'frame' };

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
    }
  | { target: 'ui'; type: 'language'; language: string }
  | { target: 'ui'; type: 'skipped'; seconds: number }
  | { target: 'ui'; type: 'stopped' }
  | { target: 'ui'; type: 'error'; message: string };

export interface OverlayMessage {
  target: 'overlay';
  event: EngineEvent;
}

export type Message = EngineCommand | BackgroundCommand | EngineEvent | OverlayMessage;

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
