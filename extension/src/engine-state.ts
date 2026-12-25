import type { EngineEvent } from './messages.ts';

export interface EngineState {
  phase: 'stopped' | 'starting' | 'downloading' | 'loading' | 'listening';
  tabId?: number;
  progress?: number;
  language?: string;
  latencyMs?: number;
  skippedSeconds: number;
  /** Something the viewer needs to know, such as why captions stopped. */
  problem?: string;
}

export const STOPPED: EngineState = { phase: 'stopped', skippedSeconds: 0 };

export function nextState(state: EngineState, event: EngineEvent): EngineState {
  switch (event.type) {
    case 'downloading':
      return { ...state, phase: 'downloading', progress: event.loadedBytes / event.totalBytes };
    case 'loading':
      return { ...state, phase: 'loading' };
    case 'listening':
      return { ...state, phase: 'listening' };
    case 'preview':
    case 'upcoming':
    case 'ahead-refused':
      return state;
    case 'caption':
      return { ...state, latencyMs: event.caption.latencyMs };
    case 'language':
      return { ...state, language: event.language };
    case 'skipped':
      return { ...state, skippedSeconds: state.skippedSeconds + event.seconds };
    case 'error':
      return { ...state, problem: event.message };
    case 'stopped':
      return state.problem ? { ...STOPPED, problem: state.problem } : STOPPED;
  }
}

/** The service worker is shut down often, so its state lives in session storage. */
export async function loadState(): Promise<EngineState> {
  const { state } = await chrome.storage.session.get<{ state?: EngineState }>('state');
  return state ?? STOPPED;
}

export const saveState = (state: EngineState): Promise<void> => chrome.storage.session.set({ state });
