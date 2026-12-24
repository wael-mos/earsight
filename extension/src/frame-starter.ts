// Runs in the frames of YouTube and of sites the user allowed. A player in a frame can appear after captions started,
// as Freefy's YouTube player does; the service worker then brings captions into it too.
import type { BackgroundCommand } from './messages.ts';

if (window !== window.top) {
  void chrome.runtime.sendMessage({ target: 'background', type: 'frame' } satisfies BackgroundCommand).catch(() => undefined);
}
