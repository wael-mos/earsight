import type { ModelName } from './models.ts';

export interface Settings {
  model: ModelName;
  /** Whisper language code, or 'auto'. */
  language: string;
  /** Text height as a percentage of the video height. */
  textSize: number;
  textColor: string;
  backgroundColor: string;
  /** Percentage. */
  backgroundOpacity: number;
  /** The most lines of captions shown at once. */
  lines: number;
  /** Whether a dash and a colour show who is talking. */
  markSpeakers: boolean;
  /** Where the viewer dragged the captions, as fractions of the video size. */
  offset: { x: number; y: number };
  /** Whether music protected by DRM is played late, so that its captions come before it. */
  playProtectedLate: boolean;
  /** Whether the captured tab is kept from the speakers. */
  silent: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  model: 'cohere',
  language: 'auto',
  textSize: 4.5,
  textColor: '#ffffff',
  backgroundColor: '#000000',
  backgroundOpacity: 85,
  lines: 2,
  markSpeakers: true,
  offset: { x: 0, y: 0 },
  playProtectedLate: true,
  silent: false,
};

export async function loadSettings(): Promise<Settings> {
  return (await chrome.storage.local.get({ ...DEFAULT_SETTINGS })) as unknown as Settings;
}

export const saveSettings = (changes: Partial<Settings>): Promise<void> => chrome.storage.local.set(changes);

export function onSettingsChanged(listener: (settings: Settings) => void): void {
  chrome.storage.local.onChanged.addListener(() => void loadSettings().then(listener));
}
