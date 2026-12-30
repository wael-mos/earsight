/** Adjustments for a site where the generic overlay is not good enough. */
export interface SiteAdapter {
  /** Hides captions drawn by the site itself. */
  css: string;
  /** The player element whose class changes when its controls appear or disappear. */
  player: string;
  /** Height in pixels covered by visible controls at the bottom of the player, and by a button to skip an advert. */
  controlsHeight(): number;
}

const SKIP_BUTTONS = '.ytp-skip-ad-button, .ytp-ad-skip-button-modern, .ytp-ad-skip-button';

const youtube: SiteAdapter = {
  css: '.ytp-caption-window-container { display: none !important; }',
  player: '.html5-video-player',
  controlsHeight() {
    const player = document.querySelector('.html5-video-player');
    if (!player) return 0;
    const areHidden = player.classList.contains('ytp-autohide');
    const controls = areHidden ? 0 : (player.querySelector('.ytp-chrome-bottom')?.getBoundingClientRect().height ?? 0);
    if (!player.classList.contains('ad-showing')) return controls;
    const skip = [...player.querySelectorAll(SKIP_BUTTONS)].find((button) => button.getClientRects().length > 0);
    if (!skip) return controls;
    return Math.max(controls, player.getBoundingClientRect().bottom - skip.getBoundingClientRect().top);
  },
};

export function adapterFor(hostname: string): SiteAdapter | undefined {
  return /(^|\.)youtube(-nocookie)?\.com$/.test(hostname) ? youtube : undefined;
}
