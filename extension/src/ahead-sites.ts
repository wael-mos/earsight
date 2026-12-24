/** The registered copy of `ahead-reader.js` for sites the user allowed. The manifest's own copy covers YouTube. */
export const AHEAD_SCRIPT_ID = 'ahead-sites';

/** The site to ask about before captioning this page, so that its sound can be read ahead next time. */
export function siteToAsk(url: string | undefined, covered: string[]): string | undefined {
  if (!url) return undefined;
  const { protocol, hostname } = new URL(url);
  if (protocol !== 'https:' && protocol !== 'http:') return undefined;
  const site = `${protocol}//${hostname}/*`;
  return covered.includes(site) ? undefined : site;
}

/** Undefined when no site was allowed. */
export function aheadScript(granted: string[], covered: string[]): chrome.scripting.RegisteredContentScript | undefined {
  const matches = granted.filter((origin) => /^https?:\/\/|^\*:\/\//.test(origin));
  if (matches.length === 0) return undefined;
  return {
    id: AHEAD_SCRIPT_ID,
    matches,
    excludeMatches: covered,
    js: ['ahead-reader.js'],
    runAt: 'document_start',
    world: 'MAIN',
  };
}

/** Where the manifest already reads ahead. */
export const coveredSites = (): string[] =>
  chrome.runtime.getManifest().content_scripts?.flatMap(({ matches }) => matches ?? []) ?? [];
