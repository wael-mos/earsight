// Usage: bun run bench [--browser chrome,edge,helium] [--model small,turbo] [--backend default,directml,webgpu]
import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, normalize } from 'node:path';
import { parseArgs } from 'node:util';
import { launchChromium } from '../tools/chromium.ts';
import { browserMiB, vramMiB } from '../tools/memory.ts';

const HERE = import.meta.dirname;
const EXTENSION = join(HERE, 'dist');
const RESULTS = join(HERE, 'results');
const CLIP = join(RESULTS, 'clip.wav');
const CLIP_TEXT =
  "Bonsoir à tous et merci d'être venus ce soir. La musique va commencer dans quelques minutes, alors prenez place et profitez du concert.";
const PORT = 47615;
const TIMEOUT_MS = 8 * 60_000;

const WEBNN = '--enable-features=WebMachineLearningNeuralNetwork';
const BACKENDS: Record<string, string[]> = {
  default: [WEBNN],
  directml: [WEBNN, '--webnn-ort-ep-device=DmlExecutionProvider,0x10de,0x2c02'],
  webgpu: [],
};

const { values } = parseArgs({
  options: {
    browser: { type: 'string', default: 'chrome' },
    model: { type: 'string', default: 'small,turbo' },
    backend: { type: 'string', default: 'default,directml' },
  },
});

function synthesizeClip(): void {
  const script = `Add-Type -AssemblyName System.Speech
$voice = New-Object System.Speech.Synthesis.SpeechSynthesizer
$voice.SelectVoiceByHints('NotSet', 'NotSet', 0, [Globalization.CultureInfo]'fr-FR')
$format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, 'Sixteen', 'Mono')
$voice.SetOutputToWaveFile($env:CLIP_PATH, $format)
$voice.Speak($env:CLIP_TEXT)
$voice.Dispose()`;
  execFileSync('powershell', ['-NoProfile', '-Command', script], {
    env: { ...process.env, CLIP_PATH: CLIP, CLIP_TEXT },
  });
}

async function runOne(browser: string, model: string, backend: string): Promise<Record<string, unknown>> {
  const flags = BACKENDS[backend];
  if (!flags) throw new Error(`unknown backend: ${backend}`);

  let latest: Record<string, unknown> = {};
  const finished = Promise.withResolvers<void>();

  const server = createServer(async (request, response) => {
    response.setHeader('Access-Control-Allow-Origin', '*');
    const url = decodeURIComponent(request.url ?? '/');
    if (request.method === 'POST') {
      let body = '';
      for await (const chunk of request) body += chunk;
      latest = JSON.parse(body) as Record<string, unknown>;
      response.end();
      if (url === '/result') finished.resolve();
      return;
    }
    if (url === '/job') {
      response.end(JSON.stringify({ model, backend, language: 'fr' }));
      return;
    }
    const file = url === '/clip.wav' ? CLIP : normalize(join(HERE, url));
    const info = await stat(file).catch(() => null);
    if (!info?.isFile() || (file !== CLIP && !file.startsWith(join(HERE, 'models')))) {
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

  const baselineVram = await vramMiB();
  let peakVram = baselineVram;
  let peakRam = 0;
  const chromium = await launchChromium(browser, (profile) => [
    '--window-size=500,400',
    '--webnn-ort-logging-level=INFO',
    '--webnn-ort-disable-cpu-fallback',
    '--enable-logging',
    `--log-file=${join(profile, 'webnn.log')}`,
    ...flags,
  ]);
  const log = join(chromium.profile, 'webnn.log');
  const sampler = setInterval(() => {
    void vramMiB().then((used) => (peakVram = Math.max(peakVram, used)));
    void browserMiB(chromium.profile).then((used) => (peakRam = Math.max(peakRam, used)));
  }, 1000);
  let timer: NodeJS.Timeout | undefined;
  try {
    await chromium.send('Extensions.loadUnpacked', { path: EXTENSION });
    await Promise.race([
      finished.promise,
      chromium.exited.then(() => Promise.reject(new Error('browser exited before reporting a result'))),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('benchmark timed out')), TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    latest['runnerError'] = String(error);
  } finally {
    clearTimeout(timer);
    clearInterval(sampler);
    await chromium.quit();
    server.closeAllConnections();
    server.close();
  }

  const logText = await readFile(log, 'utf8').catch(() => '');
  const selected = [
    ...logText.matchAll(/Selected OrtEpDevice #\d+: \{ep_name: (\w+).*?vendor: ([^,]+), vendor_id/g),
  ].map((match) => `${match[1]} on ${match[2]}`);
  await writeFile(join(RESULTS, `${browser}-${model}-${backend}.log`), logText);
  await chromium.deleteProfile();
  return {
    browser,
    model,
    backend,
    selectedProviders: [...new Set(selected)],
    peakVramMiB: peakVram - baselineVram,
    peakBrowserRamMiB: peakRam,
    ...latest,
  };
}

await mkdir(RESULTS, { recursive: true });
if (!existsSync(CLIP)) synthesizeClip();
for (const browser of values.browser.split(',')) {
  for (const model of values.model.split(',')) {
    for (const backend of values.backend.split(',')) {
      const outcome = await runOne(browser, model, backend);
      await writeFile(join(RESULTS, `${browser}-${model}-${backend}.json`), JSON.stringify(outcome, null, 2));
      console.log(JSON.stringify(outcome, null, 2));
    }
  }
}
console.log('BENCH DONE');
