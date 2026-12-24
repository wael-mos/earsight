// Plays a speech clip in a real tab, captions it with the built extension, and checks the text.
// Then restarts the browser and checks that the model is not downloaded again.
// Models are served from ../bench/models (see `bun run models` there).
import { createReadStream } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { launchChromium, unpackedExtensionId } from '../tools/chromium.ts';

const EXTENSION = join(import.meta.dirname, 'dist-e2e');
const MODELS = join(import.meta.dirname, '../bench/models');
const MODEL_FOLDERS: Record<string, string> = {
  'danyalmalik/Cohere-Transcribe-2-ONNX-WebGPU': 'cohere',
  'musetric/mel-band-roformer-duality-kara2-student-onnx': 'separator',
  'onnx-community/whisper-small': 'small',
  'onnx-community/whisper-large-v3-turbo': 'turbo',
};
const PORT = 47617;
const EXPECTED = ['bonsoir', 'merci', 'soir', 'musique', 'commencer', 'minutes', 'profitez', 'concert'];
const CLIP = join(import.meta.dirname, 'fixtures/speech-fr.wav');
const SCREENSHOTS = join(import.meta.dirname, 'dist-e2e-screenshots');
const PAGE = `<!doctype html><title>clip</title>
<style>body { margin: 0; background: #ddd } video { display: block; width: 100%; height: 100vh; background: linear-gradient(#456, #a75) }</style>
<video id="clip" src="/clip.wav"></video>`;

// Plays the clip three times from a MediaSource, the way YouTube plays its videos, with all of it downloaded at once.
const AHEAD_PAGE = `<!doctype html><title>ahead</title><video id="clip"></video><script type="module">
const bytes = (id, data) => [...id, 16 | (data.length >> 24), (data.length >> 16) & 255, (data.length >> 8) & 255, data.length & 255, ...data];
const text = (value) => [...new TextEncoder().encode(value)];
const wav = await (await fetch('/clip.wav')).arrayBuffer();
const sound = (await new OfflineAudioContext(1, 48000, 48000).decodeAudioData(wav)).getChannelData(0);
const packets = [];
let head;
const encoder = new AudioEncoder({
  output: (chunk, { decoderConfig } = {}) => {
    if (decoderConfig) head = [...new Uint8Array(decoderConfig.description)];
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    packets.push({ at: Math.round(chunk.timestamp / 1000), data });
  },
  error: (error) => { throw error; },
});
encoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1, bitrate: 96000 });
for (let i = 0; i < 3; i++) {
  const timestamp = Math.round((i * sound.length * 1e6) / 48000);
  encoder.encode(new AudioData({ format: 'f32-planar', sampleRate: 48000, numberOfChannels: 1, numberOfFrames: sound.length, timestamp, data: sound }));
}
await encoder.flush();
const rate = [...new Uint8Array(new Float32Array([48000]).buffer)].reverse();
const track = [...bytes([0xd7], [1]), ...bytes([0x73, 0xc5], [1]), ...bytes([0x83], [2]), ...bytes([0x86], text('A_OPUS')), ...bytes([0x63, 0xa2], head), ...bytes([0xe1], [...bytes([0xb5], rate), ...bytes([0x9f], [1])])];
const file = [
  ...bytes([0x1a, 0x45, 0xdf, 0xa3], [...bytes([0x42, 0x82], text('webm')), ...bytes([0x42, 0x87], [4]), ...bytes([0x42, 0x85], [2])]),
  0x18, 0x53, 0x80, 0x67, 1, 255, 255, 255, 255, 255, 255, 255,
  ...bytes([0x15, 0x49, 0xa9, 0x66], [...bytes([0x2a, 0xd7, 0xb1], [15, 66, 64]), ...bytes([0x4d, 0x80], text('e2e')), ...bytes([0x57, 0x41], text('e2e'))]),
  ...bytes([0x16, 0x54, 0xae, 0x6b], bytes([0xae], track)),
];
for (const group of Object.values(Object.groupBy(packets, ({ at }) => Math.floor(at / 5000)))) {
  const start = group[0].at;
  const blocks = group.flatMap(({ at, data }) => bytes([0xa3], [0x81, (at - start) >> 8, (at - start) & 255, 0x80, ...data]));
  file.push(...bytes([0x1f, 0x43, 0xb6, 0x75], [...bytes([0xe7], [start >> 16, (start >> 8) & 255, start & 255]), ...blocks]));
}
const source = new MediaSource();
source.addEventListener('sourceopen', () => {
  const buffer = source.addSourceBuffer('audio/webm; codecs="opus"');
  buffer.addEventListener('updateend', () => source.endOfStream(), { once: true });
  buffer.appendBuffer(new Uint8Array(file));
});
clip.src = URL.createObjectURL(source);
</script>`;

// The same three times as fragmented MP4 with AAC, from an audio element that is not on the page, as SoundCloud plays.
const AHEAD_MP4_PAGE = `<!doctype html><title>ahead mp4</title><script type="module">
const clip = (globalThis.clip = new Audio());
const source = new MediaSource();
source.addEventListener('sourceopen', async () => {
  const buffer = source.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const bytes = await (await fetch('/clip.m4a')).arrayBuffer();
  buffer.addEventListener('updateend', () => source.endOfStream(), { once: true });
  buffer.appendBuffer(bytes);
});
clip.src = URL.createObjectURL(source);
</script>`;

// The first half minute of an MP3 from an audio element that is not on the page, as Deezer plays: parts of 60 KiB that
// cut frames in two, placed by the browser one after another.
const AHEAD_MP3_PAGE = `<!doctype html><title>ahead mp3</title><script type="module">
const clip = (globalThis.clip = new Audio());
const source = new MediaSource();
source.addEventListener('sourceopen', async () => {
  const buffer = source.addSourceBuffer('audio/mpeg');
  const bytes = new Uint8Array(await (await fetch('/clip.mp3')).arrayBuffer());
  for (let at = 0; at < bytes.length; at += 61440) {
    buffer.appendBuffer(bytes.subarray(at, at + 61440));
    await new Promise((resolve) => buffer.addEventListener('updateend', resolve, { once: true }));
  }
  source.endOfStream();
});
clip.src = URL.createObjectURL(source);
</script>`;

// The clip from a player with DRM keys, as Spotify's has: its sound cannot be read ahead, so it is played late.
const DELAY_PAGE = `<!doctype html><title>delay</title><video id="clip" src="/clip.wav"></video><script type="module">
const config = [{ initDataTypes: ['keyids'], audioCapabilities: [{ contentType: 'audio/webm; codecs="opus"' }] }];
const access = await navigator.requestMediaKeySystemAccess('org.w3.clearkey', config);
await clip.setMediaKeys(await access.createMediaKeys());
globalThis.keysReady = true;
</script>`;

// A plain MP3 file in an audio element that is not on the page, as Bandcamp and Audiomack play their songs.
const AHEAD_FILE_PAGE = `<!doctype html><title>ahead file</title><script>
const clip = (globalThis.clip = new Audio());
clip.src = '/clip.mp3';
</script>`;

// The MP4 player in a frame that appears after captions started, as Freefy shows its YouTube player.
const AHEAD_FRAME_PAGE = `<!doctype html><title>ahead frame</title><body><script>
globalThis.addPlayer = () => new Promise((resolve) => {
  const frame = document.createElement('iframe');
  frame.src = '/ahead-mp4';
  frame.onload = () => resolve((globalThis.clip = frame.contentWindow.clip) !== undefined);
  document.body.append(frame);
});
</script></body>`;

interface EngineEvent {
  type: string;
  at: number;
  caption?: { text: string; latencyMs: number };
  preview?: { text: string; latencyMs: number };
  startSeconds?: number;
  event?: { caption?: { text: string } };
}

const clip = await readFile(CLIP);
const clipMp4 = await readFile(join(import.meta.dirname, 'fixtures/speech-fr.m4a'));
const clipMp3 = (await readFile(join(import.meta.dirname, 'fixtures/sun-tzu.mp3'))).subarray(0, 260_000);
const PAGES: Record<string, [string, string | Buffer]> = {
  '/clip.wav': ['audio/wav', clip],
  '/clip.m4a': ['audio/mp4', clipMp4],
  '/ahead': ['text/html', AHEAD_PAGE],
  '/ahead-mp4': ['text/html', AHEAD_MP4_PAGE],
  '/clip.mp3': ['audio/mpeg', clipMp3],
  '/ahead-mp3': ['text/html', AHEAD_MP3_PAGE],
  '/ahead-frame': ['text/html', AHEAD_FRAME_PAGE],
  '/ahead-file': ['text/html', AHEAD_FILE_PAGE],
  '/delay': ['text/html', DELAY_PAGE],
  '/delay-late': ['text/html', DELAY_PAGE],
};
let modelRequests = 0;
const server = createServer(async (request, response) => {
  const model = /^\/(.+?\/.+?)\/resolve\/\w+\/(.+)$/.exec(request.url ?? '');
  if (model) {
    modelRequests++;
    const file = join(MODELS, MODEL_FOLDERS[model[1]!]!, model[2]!);
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Content-Length', (await stat(file)).size);
    createReadStream(file).pipe(response);
    return;
  }
  const [type, body] = PAGES[request.url ?? ''] ?? ['text/html', PAGE];
  response.setHeader('Content-Type', type);
  response.end(body);
});
await new Promise<void>((resolve) => server.listen(PORT, '127.0.0.1', resolve));

const id = unpackedExtensionId(EXTENSION);
const flags = () => [
  `--allowlisted-extension-id=${id}`,
  '--autoplay-policy=no-user-gesture-required',
  '--disable-features=LocalNetworkAccessChecks',
];
const browserName = process.argv[2] ?? 'chrome';
let browser = await launchChromium(browserName, flags, undefined, { sound: true });
/** Reloading the extension right after a stop can leave the old offscreen document half closed, and start then hangs. */
let loadedIn: typeof browser | undefined;

async function openPage(url: string) {
  const targetId = await browser.openWindow(url);
  const { sessionId } = await browser.send<{ sessionId: string }>('Target.attachToTarget', {
    targetId,
    flatten: true,
  });
  const screenshot = async (name: string) => {
    const { data } = await browser.send<{ data: string }>('Page.captureScreenshot', { format: 'png' }, sessionId);
    await writeFile(join(SCREENSHOTS, `${name}.png`), data, 'base64');
  };
  const evaluate = async <T>(expression: string): Promise<T> => {
    const { result, exceptionDetails } = await browser.send<{
      result: { value: T };
      exceptionDetails?: { exception?: { description?: string } };
    }>('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? 'evaluation failed');
    return result.value;
  };
  const ready = `location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`;
  const deadline = Date.now() + 10_000;
  while (!(await evaluate<boolean>(ready).catch(() => false))) {
    if (Date.now() > deadline) throw new Error(`page did not load: ${url}`);
  }
  return Object.assign(evaluate, { screenshot });
}

const OVERLAY_TEXT = `[...document.querySelectorAll('div[popover]')].map((host) => host.shadowRoot?.querySelector('.panel')?.textContent).join('')`;

async function startCaptions(path = '/', settings: Record<string, unknown> = {}) {
  if (loadedIn !== browser) {
    await browser.send('Extensions.loadUnpacked', { path: EXTENSION });
    loadedIn = browser;
  }
  const address = `http://127.0.0.1:${PORT}${path}`;
  const page = await openPage(address);
  const popup = await openPage(`chrome-extension://${id}/popup.html`);

  const reply = await popup<{ ok: boolean; message?: string }>(`(async () => {
    globalThis.events = [];
    chrome.runtime.onMessage.addListener((m) => { if (m.target === 'ui') events.push({ ...m, at: Date.now() }); });
    const tab = (await chrome.tabs.query({})).find((t) => t.url === ${JSON.stringify(address)});
    await chrome.storage.local.set({ model: ${JSON.stringify(process.argv[3] ?? 'cohere')}, playProtectedLate: false, ...${JSON.stringify(settings)} });
    return chrome.runtime.sendMessage({ target: 'background', type: 'start', tabId: tab.id });
  })()`);
  if (!reply.ok) throw new Error(`start failed: ${reply.message}`);
  await popup(`new Promise((resolve, reject) => {
    setTimeout(() => reject(new Error('captions did not start: ' + JSON.stringify(events.map((m) => m.type)))), 120000);
    const check = (m) => {
      if (m.type === 'listening') resolve(true);
      if (m.type === 'error') reject(new Error(m.message));
    };
    events.forEach(check);
    chrome.runtime.onMessage.addListener(check);
  })`);
  return { page, popup };
}

/** Sound that is already downloaded has to be captioned before it is heard, and shown when the video gets there. */
async function checkAhead(path: string, { inFrame = false } = {}) {
  const { page, popup } = await startCaptions(path);
  if (inFrame && !(await page<boolean>('addPlayer()'))) throw new Error('the player frame did not load');
  const overlayText = inFrame ? OVERLAY_TEXT.replace('document.', `document.querySelector('iframe').contentDocument.`) : OVERLAY_TEXT;
  const read = () => popup<EngineEvent[]>('events');
  const upcoming = async () => (await read()).filter(({ type }) => type === 'upcoming');
  const deadline = Date.now() + 30_000;
  while ((await upcoming()).length < 3) {
    if (Date.now() > deadline) throw new Error(`nothing was captioned ahead: ${JSON.stringify(await read()).slice(0, 600)}`);
  }
  if (await page<string>(overlayText)) throw new Error('a caption was shown before its time');
  const lines = (await upcoming()).sort((a, b) => a.startSeconds! - b.startSeconds!);
  console.log(lines.map(({ startSeconds, event }) => `${startSeconds!.toFixed(1)} s: ${event?.caption?.text}`).join('\n'));
  const shownAfter = (position: number, seconds: number) => page<string>(`(async () => {
    clip.currentTime = ${position};
    await clip.play();
    await new Promise((resolve) => { clip.ontimeupdate = () => { if (clip.currentTime > ${position + seconds}) resolve(); }; });
    clip.pause();
    return ${overlayText};
  })()`);
  const first = await shownAfter(0, lines[0]!.startSeconds! + 1);
  if (!first.includes(lines[0]!.event!.caption!.text)) throw new Error(`the first line was not shown in time: ${first}`);
  const later = lines.at(-1)!;
  const skipped = await shownAfter(later.startSeconds! + 0.5, 1);
  if (!skipped.includes(later.event!.caption!.text)) throw new Error(`nothing was shown after a skip: ${skipped}`);
  const live = (await read()).filter(({ type }) => type === 'caption' || type === 'preview' || type === 'error');
  if (live.length > 0) throw new Error(`the sound was also captioned live: ${JSON.stringify(live).slice(0, 400)}`);
  console.log(`AHEAD OK (${path}): ${lines.length} lines before playing, shown in time, also after a skip`);
  await stopCaptions(popup);
}

/** Protected sound is played 9 s late when the viewer asks for it, so its first line waits for it instead of coming live. */
async function checkDelay(playLate: boolean) {
  // Each check has a page of its own: captions start on the first tab with that address.
  const { page, popup } = await startCaptions(playLate ? '/delay-late' : '/delay', { playProtectedLate: playLate });
  if (!(await page<boolean>('globalThis.keysReady === true'))) throw new Error('the player got no DRM keys');
  const playedAt = await page<number>('clip.play().then(() => Date.now())');
  let shownAfter: number | undefined;
  let text = '';
  while (Date.now() - playedAt < 14_000 && !text) {
    text = await page<string>(OVERLAY_TEXT);
    shownAfter = (Date.now() - playedAt) / 1000;
  }
  if (!text.toLowerCase().includes('bonsoir')) throw new Error(`nothing was shown while the sound was played late: ${text}`);
  const [earliest, latest] = playLate ? [7.5, 11] : [0, 5];
  if (shownAfter! < earliest || shownAfter! > latest) throw new Error(`the first line came ${shownAfter!.toFixed(1)} s after play, playing late: ${playLate}`);
  console.log(`DELAY OK (${playLate ? 'on' : 'off'}): the first line came ${shownAfter!.toFixed(1)} s after play: ${text}`);
  await stopCaptions(popup);
}

/** As the popup and the shortcut do: a start while captions run would drop the new tab's first events. */
function stopCaptions(popup: Awaited<ReturnType<typeof startCaptions>>['popup']) {
  return popup(`new Promise((resolve, reject) => {
    setTimeout(() => reject(new Error('captions did not stop')), 30000);
    chrome.runtime.onMessage.addListener((m) => { if (m.type === 'stopped' || m.type === 'error') resolve(true); });
    chrome.runtime.sendMessage({ target: 'background', type: 'stop' });
  })`);
}

try {
  await mkdir(SCREENSHOTS, { recursive: true });
  const { page, popup } = await startCaptions();

  await popup.screenshot('popup');
  const playedAt = await page<number>(`clip.play().then(() => Date.now())`);
  await page(`new Promise((resolve) => setTimeout(resolve, 6500))`);
  await page.screenshot('live');
  await page(`new Promise((resolve) => { clip.onended = () => setTimeout(resolve, 1500); })`);
  await page.screenshot('captions');
  const shownText = (await page<string>(OVERLAY_TEXT)).toLowerCase();
  // The second time, enough has been heard to settle the language, and the model for it takes over.
  await page(`new Promise((resolve) => { clip.onended = () => setTimeout(resolve, 1500); clip.play(); })`);

  await popup(`globalThis.redetected = new Promise((resolve, reject) => {
    setTimeout(() => reject(new Error('a new video did not restart language detection')), 5000);
    chrome.runtime.onMessage.addListener((m) => { if (m.type === 'redetect') resolve(true); });
  }); undefined`);
  await page(`clip.load()`);
  await popup('redetected');

  await popup(`new Promise((resolve) => {
    chrome.runtime.onMessage.addListener((m) => { if (m.type === 'stopped' || m.type === 'error') resolve(true); });
    chrome.runtime.sendMessage({ target: 'background', type: 'stop' });
  })`);

  const events = await popup<EngineEvent[]>('events');
  const shown = events.filter((event) => event.type !== 'downloading');
  console.log(shown.map((event) => JSON.stringify(event)).join('\n'));
  const text = events.map((event) => event.caption?.text ?? '').join(' ').toLowerCase();
  const missing = EXPECTED.filter((word) => !text.includes(word) || !shownText.includes(word));
  const problems = events.filter((event) => event.type === 'error' || event.type === 'skipped');
  if (missing.length > 0 || problems.length > 0) {
    throw new Error(`missing words: ${missing.join(', ') || 'none'}; problems: ${problems.length}`);
  }
  const settled = events.findIndex((event) => event.type === 'language');
  if (settled < 0 || !events.slice(settled).some((event) => event.caption)) {
    throw new Error('no caption came after the language was settled');
  }
  const latencies = events.flatMap((event) => (event.caption ? [Math.round(event.caption.latencyMs)] : []));
  const previews = events.filter((event) => event.preview?.text);
  const firstPreview = previews[0]?.at ?? Infinity;
  const firstCaption = events.find((event) => event.caption)!.at;
  if (firstPreview > firstCaption - 1000) throw new Error('no words were shown while the phrase was being spoken');
  const ages = previews.map((event) => event.preview!.latencyMs).sort((a, b) => a - b);
  console.log(
    `first words ${firstPreview - playedAt} ms after the speech began; ${previews.length} previews, ` +
      `text ${Math.round(ages[ages.length >> 1]!)} ms behind the audio (worst ${Math.round(ages.at(-1)!)} ms)`,
  );
  console.log(`finals ${latencies.join(', ')} ms after each phrase ended`);

  await browser.quit();
  browser = await launchChromium(browserName, flags, browser.profile, { sound: true });
  const requestsBefore = modelRequests;
  const restartedAt = Date.now();
  const { popup: restarted } = await startCaptions();
  if (modelRequests !== requestsBefore) throw new Error('the model was downloaded again after a restart');
  console.log(`E2E OK: ready ${Date.now() - restartedAt} ms after a browser restart, nothing downloaded`);
  await stopCaptions(restarted);
  await checkAhead('/ahead');
  await checkAhead('/ahead-mp4');
  await checkAhead('/ahead-mp3');
  await checkAhead('/ahead-frame', { inFrame: true });
  await checkAhead('/ahead-file');
  await checkDelay(false);
  await checkDelay(true);
} finally {
  await browser.quit();
  await browser.deleteProfile();
  server.close();
}
