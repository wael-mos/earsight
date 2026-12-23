/** Adjustments for a site where the generic overlay is not good enough. */
export interface SiteAdapter {
  /** Hides captions drawn by the site itself. */
  css: string;
  /** The player element whose class changes when its controls appear or disappear. */
  player: string;
  /** Height in pixels covered by visible controls at the bottom of the player. */
  controlsHeight(): number;
}

const youtube: SiteAdapter = {
  css: '.ytp-caption-window-container { display: none !important; }',
  player: '.html5-video-player',
  controlsHeight() {
    const player = document.querySelector('.html5-video-player');
    if (!player || player.classList.contains('ytp-autohide')) return 0;
    return player.querySelector('.ytp-chrome-bottom')?.getBoundingClientRect().height ?? 0;
  },
};

export function adapterFor(hostname: string): SiteAdapter | undefined {
  return /(^|\.)youtube(-nocookie)?\.com$/.test(hostname) ? youtube : undefined;
}
