// Captions recordings with the built extension, faster than real time, and counts word errors against their text.
// Usage: bun run accuracy [cohere|turbo|small] [fp16|q4f16|q4] [chrome|edge|helium] [ahead]. Turbo comes in fp16 and q4f16, Small in fp16 and q4; Cohere ignores the format. With `ahead`, phrases are captioned as those read ahead are. Models are served from ../bench/models (see `bun run models` there).
import { createReadStream } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { launchChromium, unpackedExtensionId } from '../tools/chromium.ts';
import { browserMiB, vramMiB } from '../tools/memory.ts';
import type { captionClips } from './src/accuracy-page.ts';

const EXTENSION = join(import.meta.dirname, 'dist-accuracy');
const MODELS = join(import.meta.dirname, '../bench/models');
const FIXTURES = join(import.meta.dirname, 'fixtures');
const PORT = 47616;
const NUMBERS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const CLIPS = [
  { name: 'sun-tzu', audio: 'sun-tzu.mp3', language: 'en' },
  { name: 'speech-fr', audio: 'speech-fr.wav', language: 'fr' },
];
const [model = 'cohere', format = 'fp16', browserName = 'chrome', way] = process.argv.slice(2);
if (way !== undefined && way !== 'ahead') throw new Error(`The fourth argument can only be "ahead", not "${way}".`);
const ahead = way === 'ahead';

function wordsOf(text: string): string[] {
  const words = text.toLowerCase().replaceAll('’', "'").match(/[\p{L}\p{N}]+(?:'\p{L}+)*/gu) ?? [];
  return words.map((word) => NUMBERS[Number(word)] ?? word);
}

/** The fewest changes that turn the reference into the captions, as "said>captioned", "-missed" and "+added". */
function wordErrors(reference: string[], captions: string[]): string[] {
  const costs = [Uint32Array.from({ length: captions.length + 1 }, (_, column) => column)];
  for (let row = 1; row <= reference.length; row++) {
    const above = costs[row - 1]!;
    const current = new Uint32Array(captions.length + 1);
    current[0] = row;
    for (let column = 1; column <= captions.length; column++) {
      const changed = reference[row - 1] === captions[column - 1] ? 0 : 1;
      current[column] = Math.min(above[column - 1]! + changed, above[column]! + 1, current[column - 1]! + 1);
    }
    costs.push(current);
  }
  const errors: string[] = [];
  let row = reference.length;
  let column = captions.length;
  while (row > 0 || column > 0) {
    const cost = costs[row]![column]!;
    const same = reference[row - 1] === captions[column - 1];
    if (row > 0 && column > 0 && cost === costs[row - 1]![column - 1]! + (same ? 0 : 1)) {
      if (!same) errors.push(`${reference[row - 1]}>${captions[column - 1]}`);
      row--;
      column--;
    } else if (column > 0 && cost === costs[row]![column - 1]! + 1) {
      errors.push(`+${captions[--column]}`);
    } else {
      errors.push(`-${reference[--row]}`);
    }
  }
  return errors.reverse();
}

const server = createServer(async (request, response) => {
  const url = request.url ?? '/';
  // The extension always asks for the fp16 files, and downloads the separation model as it does for a user.
  const file = url.startsWith('/clips/')
    ? join(FIXTURES, url.slice('/clips/'.length))
    : join(MODELS, url.replace(/^\/.+\/resolve\/\w+\//, '/separator/').replace('_fp16.onnx', `_${format}.onnx`));
  const info = await stat(file).catch(() => undefined);
  response.setHeader('Access-Control-Allow-Origin', '*');
  if (!info?.isFile()) {
    response.writeHead(404).end();
    return;
  }
  response.setHeader('Content-Length', info.size);
  createReadStream(file).pipe(response);
});
await new Promise<void>((resolve, reject) => {
  server.once('error', reject);
  server.listen(PORT, '127.0.0.1', resolve);
});

const vramBefore = await vramMiB();
// The window stays in the background, where Chromium would slow down the timers that feed the audio.
const browser = await launchChromium(browserName, () => [
  '--disable-features=LocalNetworkAccessChecks',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
]);
try {
  await browser.send('Extensions.loadUnpacked', { path: EXTENSION });
  const page = `chrome-extension://${unpackedExtensionId(EXTENSION)}/accuracy-page.html`;
  const targetId = await browser.openWindow(page);
  const { sessionId } = await browser.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
  const evaluate = async <T>(expression: string): Promise<T> => {
    const { result, exceptionDetails } = await browser.send<{
      result: { value: T };
      exceptionDetails?: { exception?: { description?: string } };
    }>('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? 'evaluation failed');
    return result.value;
  };
  const ready = `location.href === ${JSON.stringify(page)} && document.readyState === 'complete'`;
  const deadline = Date.now() + 10_000;
  while (!(await evaluate<boolean>(ready).catch(() => false))) {
    if (Date.now() > deadline) throw new Error(`page did not load: ${page}`);
  }

  const origin = `http://127.0.0.1:${PORT}`;
  const clips = CLIPS.map(({ audio, language }) => ({ url: `${origin}/clips/${audio}`, language }));
  const args = [origin, model, clips, ahead].map((value) => JSON.stringify(value)).join(', ');
  let finished = false;
  const captioning = evaluate<Awaited<ReturnType<typeof captionClips>>>(
    `import('./accuracy-page.js').then(({ captionClips }) => captionClips(${args}))`,
  ).finally(() => {
    finished = true;
  });
  const peak = { ram: 0, vram: 0 };
  const watchMemory = async () => {
    while (!finished) {
      const [ram, vram] = await Promise.all([browserMiB(browser.profile), vramMiB()]);
      peak.ram = Math.max(peak.ram, ram);
      peak.vram = Math.max(peak.vram, vram - vramBefore);
    }
  };
  const [results] = await Promise.all([captioning, watchMemory()]);
  const details = join(EXTENSION, `captions-${model}-${format}${ahead ? '-ahead' : ''}.json`);
  await writeFile(details, JSON.stringify(results, null, 2));

  for (const [index, { name }] of CLIPS.entries()) {
    const captions = results[index]!;
    const reference = wordsOf(await readFile(join(FIXTURES, `${name}.txt`), 'utf8'));
    const errors = wordErrors(reference, wordsOf(captions.map(({ text }) => text).join(' ')));
    const times = captions.map(({ ms }) => ms).sort((a, b) => a - b);
    const [median, slow] = [0.5, 0.95].map((share) => times[Math.floor(times.length * share)]!.toFixed(0));
    console.log(`${model} ${format}${ahead ? ' ahead' : ''}, ${name}: ${errors.length} word errors in ${reference.length} words, ${captions.length} captions, median ${median} ms, 95% within ${slow} ms`);
    if (errors.length > 0) console.log(errors.join('  '));
  }
  console.log(`Peak memory: ${peak.ram} MiB RAM for the browser, ${peak.vram} MiB VRAM above the start`);
  console.log(`Captions: ${details}`);
} finally {
  await browser.quit();
  await browser.deleteProfile();
  server.closeAllConnections();
  server.close();
}
