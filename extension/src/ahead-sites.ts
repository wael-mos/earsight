/** The registered copies of `ahead-reader.js` and `frame-starter.js` for sites the user allowed. The manifest's own copies cover YouTube. */
export const AHEAD_SCRIPT_IDS = ['ahead-sites', 'ahead-frames'];

/** The site to ask about before captioning this page or a frame in it, so that its sound can be read ahead next time. */
export function siteToAsk(url: string | undefined, covered: string[]): string | undefined {
  if (!url) return undefined;
  const { protocol, hostname } = new URL(url);
  if (protocol !== 'https:' && protocol !== 'http:') return undefined;
  const site = `${protocol}//${hostname}/*`;
  return covered.includes(site) ? undefined : site;
}

/** Empty when no site was allowed. Players are often in frames, as Dailymotion's is, so both run in every frame. */
export function aheadScripts(granted: string[], covered: string[]): chrome.scripting.RegisteredContentScript[] {
  const matches = granted.filter((origin) => /^https?:\/\/|^\*:\/\//.test(origin));
  if (matches.length === 0) return [];
  const [reader, starter] = AHEAD_SCRIPT_IDS as [string, string];
  const common = { matches, excludeMatches: covered, allFrames: true };
  return [
    { ...common, id: reader, js: ['ahead-reader.js'], runAt: 'document_start', world: 'MAIN' },
    { ...common, id: starter, js: ['frame-starter.js'] },
  ];
}

/** Where the manifest already reads ahead. */
export const coveredSites = (): string[] => [
  ...new Set(chrome.runtime.getManifest().content_scripts?.flatMap(({ matches }) => matches ?? []) ?? []),
];
