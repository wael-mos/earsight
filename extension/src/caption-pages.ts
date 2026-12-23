type Fits = (start: number, end: number) => boolean;

/** Fills each page as far as it fits, ending after punctuation when that keeps the page at least half full. */
function greedyStarts(text: string, from: number, fits: Fits): number[] {
  const starts: number[] = [];
  let start = from;
  while (start < text.length) {
    starts.push(start);
    if (fits(start, text.length)) break;
    let word = -1;
    let clause = -1;
    for (const { index, 0: gap } of text.slice(start).matchAll(/\s+/g)) {
      const end = start + index;
      if (index === 0) continue;
      if (!fits(start, end)) {
        if (word < 0) word = end + gap.length;
        break;
      }
      word = end + gap.length;
      if (/[.!?;:,]$/.test(text.slice(start, end))) clause = word;
    }
    if (word < 0) break;
    start = clause > start && clause - start >= (word - start) / 2 ? clause : word;
  }
  return starts;
}

/**
 * Where each page of a caption starts, so that every page fits. Pages are about equally long, because each one is
 * shown while its words are sung, and a short last page would flash by. Ends after punctuation are preferred. A single
 * word that does not fit gets a page of its own.
 */
export function pageStarts(text: string, fits: Fits): number[] {
  const known = new Map<string, boolean>();
  const fit: Fits = (start, end) => {
    const key = `${start}:${end}`;
    if (!known.has(key)) known.set(key, fits(start, end));
    return known.get(key)!;
  };
  let start = Math.max(0, text.search(/\S/));
  const pages = greedyStarts(text, start, fit).length;
  const starts: number[] = [];
  for (let left = pages; left > 1; left--) {
    starts.push(start);
    const target = start + (text.length - start) / left;
    let best = -1;
    let bestDistance = Infinity;
    for (const { index, 0: gap } of text.slice(start).matchAll(/\s+/g)) {
      const end = start + index;
      if (index === 0) continue;
      if (!fit(start, end)) break;
      const next = end + gap.length;
      if (greedyStarts(text, next, fit).length > left - 1) continue;
      const distance = Math.abs(next - target) * (/[.!?;:,]$/.test(text.slice(start, end)) ? 0.5 : 1);
      if (distance < bestDistance) {
        best = next;
        bestDistance = distance;
      }
    }
    start = best > start ? best : (greedyStarts(text, start, fit)[1] ?? text.length);
    if (start >= text.length) return starts;
  }
  starts.push(start);
  return starts;
}
