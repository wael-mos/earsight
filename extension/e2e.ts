// Plays a speech clip in a real tab, captions it with the built extension, and checks the text.
// Then restarts the browser and checks that the model is not downloaded again.
// Models are served from ../bench/models (see `bun run models` there).
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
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
const SITE = `http://127.0.0.1:${PORT}`;
const EXPECTED = ['bonsoir', 'merci', 'soir', 'musique', 'commencer', 'minutes', 'profitez', 'concert'];
const CLIP = join(import.meta.dirname, 'fixtures/speech-fr.wav');
const SCREENSHOTS = join(import.meta.dirname, 'dist-e2e-screenshots');
const PAGE = `<!doctype html><title>clip</title>
<style>body { margin: 0; background: #ddd } video { display: block; width: 100%; height: 100vh; background: linear-gradient(#456, #a75) }</style>
<video id="clip" src="/clip.wav"></video>`;

// Only an address that a script gives the player is read ahead before it plays.
const TRANSCRIPT_PAGE = PAGE.replace('<title>clip', '<title>Read ahead').replace(' src="/clip.wav"></video>', `></video><script>clip.src = '/clip-90s.mp3';</script>`);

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

// An MP3 from an audio element that is not on the page, as Deezer plays: parts of 60 KiB that cut frames in two, placed
// by the browser one after another.
const aheadMp3Page = (address: string) => `<!doctype html><title>ahead mp3</title><script type="module">
const clip = (globalThis.clip = new Audio());
const source = new MediaSource();
source.addEventListener('sourceopen', async () => {
  const buffer = source.addSourceBuffer('audio/mpeg');
  const bytes = new Uint8Array(await (await fetch('${address}')).arrayBuffer());
  for (let at = 0; at < bytes.length; at += 61440) {
    buffer.appendBuffer(bytes.subarray(at, at + 61440));
    await new Promise((resolve) => buffer.addEventListener('updateend', resolve, { once: true }));
  }
  source.endOfStream();
});
clip.src = URL.createObjectURL(source);
</script>`;

// Tracks that each play from a new audio element off the page. The one before is only paused. A track can come in parts.
const AHEAD_TRACKS_PAGE = `<!doctype html><title>ahead tracks</title><script>
globalThis.playTrack = async (type, address, parts = 1) => {
  globalThis.clip?.pause();
  const clip = (globalThis.clip = new Audio());
  const source = new MediaSource();
  source.addEventListener('sourceopen', async () => {
    const buffer = source.addSourceBuffer(type);
    const bytes = await (await fetch(address)).arrayBuffer();
    let at = 0;
    globalThis.appendNext = () => new Promise((resolve) => {
      buffer.addEventListener('updateend', () => {
        if (at >= bytes.byteLength) source.endOfStream();
        resolve(true);
      }, { once: true });
      buffer.appendBuffer(bytes.slice(at, (at += Math.ceil(bytes.byteLength / parts))));
    });
    await appendNext();
  });
  clip.src = URL.createObjectURL(source);
  await clip.play();
  return clip.src;
};
</script>`;

// The clip from a player with DRM keys, whose sound cannot be read ahead.
const delayPage = (load: string) => `<!doctype html><title>delay</title><body><script>
globalThis.ready = (async () => {
  const config = [{ initDataTypes: ['keyids'], audioCapabilities: [{ contentType: 'audio/webm; codecs="opus"' }] }];
  const access = await navigator.requestMediaKeySystemAccess('org.w3.clearkey', config);
  const clip = (globalThis.clip = document.createElement('video'));
  ${load}
  await clip.setMediaKeys(await access.createMediaKeys());
  return true;
})();
</script></body>`;

// As Spotify plays: a video element without a picture that is not on the page.
const DELAY_PAGE = delayPage(`clip.src = '/clip.wav';`);

/** Makes a WAV file of samples at 48 kHz. Its sound is not read ahead. */
const WAV_OF = `(speech) => {
  const wav = new DataView(new ArrayBuffer(44 + speech.length * 2));
  [0x52494646, 0, 0x57415645, 0x666d7420, 0, 0, 0, 0, 0, 0x64617461].forEach((word, i) => wav.setUint32(i * 4, word));
  [[4, 36 + speech.length * 2], [16, 16], [20, 0x10001], [24, 48000], [28, 96000], [32, 0x100002], [40, speech.length * 2]].forEach(([at, value]) => wav.setUint32(at, value, true));
  speech.forEach((sample, i) => wav.setInt16(44 + i * 2, sample * 32767, true));
  return wav;
}`;

// A minute and a half of speech, long enough to get ahead of. As a WAV, it cannot be read ahead.
const DELAY_LONG_PAGE = delayPage(`
  const speech = (await new OfflineAudioContext(1, 48000, 48000).decodeAudioData(await (await fetch('/clip-90s.mp3')).arrayBuffer())).getChannelData(0);
  const wav = (${WAV_OF})(speech);
  clip.src = URL.createObjectURL(new Blob([wav]));
  document.body.append(clip);
`);

// With a picture, as Netflix plays. The page records it first, which takes as long as the clip.
const DELAY_PICTURE_PAGE = delayPage(`
  const context = new AudioContext();
  const speech = context.createBufferSource();
  speech.buffer = await context.decodeAudioData(await (await fetch('/clip.wav')).arrayBuffer());
  const sound = context.createMediaStreamDestination();
  speech.connect(sound);
  const canvas = document.createElement('canvas');
  const drawing = setInterval(() => canvas.getContext('2d').fillRect(0, 0, Math.random() * 300, 150), 100);
  const recorder = new MediaRecorder(new MediaStream([...canvas.captureStream().getTracks(), ...sound.stream.getTracks()]));
  const recorded = new Promise((resolve) => { recorder.ondataavailable = ({ data }) => resolve(data); });
  speech.onended = () => recorder.stop();
  recorder.start();
  speech.start();
  clip.src = URL.createObjectURL(await recorded);
  clearInterval(drawing);
  document.body.append(clip);
`);

// A plain MP3 file in an audio element that is not on the page, as Bandcamp and Audiomack play their songs.
const aheadFilePage = (address: string) => `<!doctype html><title>ahead file</title><script>
const clip = (globalThis.clip = new Audio());
clip.src = '${address}';
</script>`;

// Players in frames that appear after captions started, as Freefy shows its YouTube player.
const AHEAD_FRAME_PAGE = `<!doctype html><title>ahead frame</title><body><script>
globalThis.addPlayer = (path) => new Promise((resolve) => {
  const frame = document.createElement('iframe');
  frame.src = path;
  frame.onload = () => resolve((globalThis.clip = frame.contentWindow.clip) !== undefined);
  document.body.append(frame);
});
</script></body>`;

// Can add a video that plays muted, as pages show previews, though its sound could be read ahead. And a player in a frame.
const MUTED_PAGE = AHEAD_FRAME_PAGE.replace('<script>', `<script>
globalThis.captionsOn = new Promise((resolve) => document.addEventListener('earsight-listen', () => resolve(), { once: true }));
globalThis.addMuted = () => {
  const video = (globalThis.silent = document.createElement('video'));
  video.muted = true;
  video.style = 'display: block; width: 640px; height: 360px';
  video.src = '/clip-90s.mp3';
  document.body.append(video);
  return video.play();
};`);

// An MP3 of 8,000 bytes a second, of which only the next seconds are there, as in a livestream.
const THIN_PAGE = `<!doctype html><title>thin buffer</title><script type="module">
const clip = (globalThis.clip = new Audio());
globalThis.secondsInHand = 4;
const source = new MediaSource();
source.addEventListener('sourceopen', async () => {
  const buffer = source.addSourceBuffer('audio/mpeg');
  const bytes = new Uint8Array(await (await fetch('/clip-90s.mp3')).arrayBuffer());
  for (let second = 0; second * 8000 < bytes.length; second++) {
    while (second >= clip.currentTime + secondsInHand) {
      await new Promise((resolve) => clip.addEventListener('timeupdate', resolve, { once: true }));
    }
    buffer.appendBuffer(bytes.subarray(second * 8000, (second + 1) * 8000));
    await new Promise((resolve) => buffer.addEventListener('updateend', resolve, { once: true }));
  }
  source.endOfStream();
});
clip.src = URL.createObjectURL(source);
</script>`;

// Its song has loaded before captions can come into the frame, because the page waits for it.
const EARLY_PLAYER_PAGE = `<!doctype html><title>early player</title><video id="clip"></video><script>
clip.onloadedmetadata = () => fetch('/song-loaded');
fetch('/clip.mp3').then((response) => response.blob()).then((file) => { clip.src = URL.createObjectURL(file); });
</script><script src="/after-song.js"></script>`;

interface EngineEvent {
  type: string;
  at: number;
  caption?: { text: string; latencyMs: number; startSeconds: number; durationSeconds: number };
  preview?: { text: string; latencyMs: number };
  stream?: string;
  startSeconds?: number;
  endSeconds?: number;
  event?: { caption?: { text: string } };
  improved?: true;
}

const clip = await readFile(CLIP);
const clipMp4 = await readFile(join(import.meta.dirname, 'fixtures/speech-fr.m4a'));
/** 8,000 bytes a second. */
const speechMp3 = await readFile(join(import.meta.dirname, 'fixtures/sun-tzu.mp3'));
const PAGES: Record<string, [string, string | Buffer]> = {
  '/clip.wav': ['audio/wav', clip],
  '/clip.m4a': ['audio/mp4', clipMp4],
  '/ahead': ['text/html', AHEAD_PAGE],
  '/ahead-improved': ['text/html', AHEAD_PAGE],
  '/ahead-pause': ['text/html', AHEAD_PAGE],
  '/ahead-muted': ['text/html', AHEAD_PAGE],
  '/ahead-muted-next': ['text/html', aheadFilePage('/clip.mp3')],
  '/muted': ['text/html', MUTED_PAGE],
  '/thin-buffer': ['text/html', THIN_PAGE],
  '/live-beside-paused': ['text/html', MUTED_PAGE],
  '/transcript': ['text/html', TRANSCRIPT_PAGE],
  '/ahead-mp4': ['text/html', AHEAD_MP4_PAGE],
  '/clip.mp3': ['audio/mpeg', speechMp3.subarray(0, 260_000)],
  '/clip-90s.mp3': ['audio/mpeg', speechMp3.subarray(0, 720_000)],
  '/long.mp3': ['audio/mpeg', Buffer.concat(Array<Buffer>(5).fill(speechMp3))],
  '/ahead-mp3': ['text/html', aheadMp3Page('/clip.mp3')],
  '/ahead-mp3-90s': ['text/html', aheadMp3Page('/clip-90s.mp3')],
  '/ahead-crash': ['text/html', aheadMp3Page('/clip-90s.mp3')],
  '/ahead-tracks': ['text/html', AHEAD_TRACKS_PAGE],
  '/ahead-open': ['text/html', AHEAD_TRACKS_PAGE],
  '/ahead-frame': ['text/html', AHEAD_FRAME_PAGE],
  '/ahead-two-frames': ['text/html', AHEAD_FRAME_PAGE],
  '/live-frame': ['text/html', AHEAD_FRAME_PAGE],
  '/live-new-frame': ['text/html', AHEAD_FRAME_PAGE],
  '/live-pause': ['text/html', AHEAD_FRAME_PAGE],
  '/early-player': ['text/html', EARLY_PLAYER_PAGE],
  '/after-song.js': ['text/javascript', ''],
  '/ahead-file': ['text/html', aheadFilePage('/clip.mp3')],
  '/ahead-file-long': ['text/html', aheadFilePage('/long.mp3')],
  '/silent-frame': ['text/html', AHEAD_FRAME_PAGE],
  '/delay': ['text/html', DELAY_PAGE],
  '/delay-ahead': ['text/html', DELAY_LONG_PAGE],
  '/delay-end': ['text/html', DELAY_PAGE],
  '/delay-paused': ['text/html', DELAY_PAGE],
  '/delay-playing': ['text/html', DELAY_PAGE],
  '/delay-picture': ['text/html', DELAY_PICTURE_PAGE],
};
let modelRequests = 0;
const songLoaded = Promise.withResolvers<void>();
const server = createServer(async (request, response) => {
  if (request.url === '/song-loaded') songLoaded.resolve();
  if (request.url === '/after-song.js') await songLoaded.promise;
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
  // Without ranges, Chrome cannot skip in a file it has not downloaded yet.
  response.setHeader('Accept-Ranges', 'bytes');
  const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '') ?? [];
  if (from === undefined || Number(from) >= body.length) {
    response.end(body);
    return;
  }
  const end = Math.min(to ? Number(to) + 1 : Infinity, body.length);
  response.writeHead(206, { 'Content-Range': `bytes ${from}-${end - 1}/${body.length}` });
  response.end(body.slice(Number(from), end));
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

/** Keeps the profile, and with it the models. */
async function restartBrowser() {
  await browser.quit();
  browser = await launchChromium(browserName, flags, browser.profile, { sound: true });
}

async function attach(targetId: string): Promise<string> {
  return (await browser.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })).sessionId;
}

/** Runs code in a page or a worker. */
function evaluateIn(sessionId: string) {
  return async <T>(expression: string): Promise<T> => {
    const { result, exceptionDetails } = await browser.send<{
      result: { value: T };
      exceptionDetails?: { exception?: { description?: string } };
    }>('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? 'evaluation failed');
    return result.value;
  };
}

const KEY_CODES = { Tab: 9, Enter: 13, Escape: 27 };

/** `script` runs before those of the page. */
async function openPage(url: string, script?: string) {
  const sessionId = await attach(await browser.openWindow(script ? 'about:blank' : url));
  const evaluate = evaluateIn(sessionId);
  const screenshot = async (name: string) => {
    const { data } = await browser.send<{ data: string }>('Page.captureScreenshot', { format: 'png' }, sessionId);
    await writeFile(join(SCREENSHOTS, `${name}.png`), data, 'base64');
  };
  const loaded = async (address: string) => {
    const ready = `location.href === ${JSON.stringify(address)} && document.readyState === 'complete'`;
    const deadline = Date.now() + 10_000;
    while (!(await evaluate<boolean>(ready).catch(() => false))) {
      if (Date.now() > deadline) throw new Error(`page did not load: ${address}`);
    }
  };
  const goTo = async (address: string) => {
    await browser.send('Page.navigate', { url: address }, sessionId);
    await loaded(address);
  };
  const press = async (key: keyof typeof KEY_CODES) => {
    // Without it, a page in a window behind another one has no focus.
    await browser.send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId);
    const event = { key, code: key, windowsVirtualKeyCode: KEY_CODES[key], ...(key === 'Enter' && { text: '\r' }) };
    await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', ...event }, sessionId);
    await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event }, sessionId);
  };
  const resize = (size: { width: number; height: number }) =>
    browser.send('Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: 1, mobile: false }, sessionId);
  const write = (text: string) => browser.send('Input.insertText', { text }, sessionId);
  if (script) {
    await browser.send('Page.enable', {}, sessionId);
    await browser.send('Page.addScriptToEvaluateOnNewDocument', { source: script }, sessionId);
    await goTo(url);
  } else await loaded(url);
  return Object.assign(evaluate, { screenshot, goTo, press, resize, write });
}
type Page = Awaited<ReturnType<typeof openPage>>;

/** All lines shown so far, one after another. The page keeps them after captions stopped, and has each only once. */
const OVERLAY_TEXT = `[...document.querySelectorAll('div[popover]')].map((host) => host.shadowRoot?.querySelector('.panel')?.textContent).join('')`;
/** Only the lines that have not left yet. */
const ON_SCREEN = OVERLAY_TEXT.replace('.panel', '.phrases');
/** The same without live words. */
const FINISHED_ON_SCREEN = `[...document.querySelectorAll('div[popover]')].flatMap((host) => [...host.shadowRoot.querySelectorAll('.phrases .phrase:not(:has(.tentative))')]).map((phrase) => phrase.textContent).join('')`;

async function startCaptions(path = '/', settings: Record<string, unknown> = {}, opened?: Page) {
  if (loadedIn !== browser) {
    await browser.send('Extensions.loadUnpacked', { path: EXTENSION });
    loadedIn = browser;
  }
  const address = SITE + path;
  const page = opened ?? (await openPage(address));
  const popup = await openPage(`chrome-extension://${id}/popup.html`);

  const reply = await popup<{ ok: boolean; message?: string }>(`(async () => {
    globalThis.events = [];
    chrome.runtime.onMessage.addListener((m) => { if (m.target === 'ui') events.push({ ...m, at: Date.now() }); });
    const tab = (await chrome.tabs.query({})).find((t) => t.url === ${JSON.stringify(address)});
    await chrome.storage.local.clear();
    await chrome.storage.local.set({ model: ${JSON.stringify(process.argv[3] ?? 'cohere')}, ...${JSON.stringify(settings)} });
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

const isSameLine = (a: EngineEvent, b: EngineEvent) =>
  a.type === b.type && a.stream === b.stream && a.startSeconds === b.startSeconds;

/** Waits until this many lines are captioned ahead, and returns their last versions in the order of their sound. */
async function linesAhead(popup: Page, count: number, fits: (line: EngineEvent) => boolean = () => true) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const events = await popup<EngineEvent[]>('events');
    const versions = events.filter((event) => event.type === 'upcoming' && fits(event));
    const lines = versions.filter((version, i) => !versions.slice(i + 1).some((later) => isSameLine(later, version)));
    if (lines.length >= count) return lines.sort((a, b) => a.startSeconds! - b.startSeconds!);
    if (Date.now() > deadline) {
      const seen = events
        .filter(({ type }) => type !== 'downloading')
        .map(({ type, stream = '', startSeconds, improved }) =>
          `${improved ? 'improved ' : ''}${type} ${stream.slice(-4)} ${startSeconds?.toFixed(1) ?? ''}`.trim(),
        );
      throw new Error(`${lines.length} of ${count} lines were captioned ahead; seen: ${seen.join(', ')}`);
    }
  }
}
const isOf = (stream: string) => (line: EngineEvent) => line.stream === stream;

/** The clip has two lines, and the page of `/ahead` plays it three times. */
const LINES_AHEAD = 6;

/** Waits for the better versions of all lines of `/ahead` but the last, and returns the last version of each line. */
async function improvedLines(popup: Page) {
  const lines = await linesAhead(popup, LINES_AHEAD, ({ improved }) => !improved);
  const isBetter = (event: EngineEvent, line: EngineEvent) =>
    event.improved === true && isSameLine(event, line) && event.endSeconds === line.endSeconds;
  // No sound follows the last one.
  const improvable = lines.slice(0, -1);
  await linesAhead(popup, improvable.length, (event) => improvable.some((line) => isBetter(event, line)));
  const events = await popup<EngineEvent[]>('events');
  const early = events.find(
    (event, i) => event.improved && !events.slice(0, i).some((line) => !line.improved && isBetter(event, line)),
  );
  if (early) throw new Error(`better words came without a first version of their line: ${JSON.stringify(early)}`);
  return linesAhead(popup, LINES_AHEAD);
}

/** Whether this text has the words of this line. A better version may have come since the line was read. */
async function hasLine(popup: Page, line: EngineEvent, shown: string) {
  const versions = (await popup<EngineEvent[]>('events')).filter((event) => isSameLine(event, line));
  return versions.some(({ event }) => event?.caption && shown.includes(event.caption.text));
}

/** What has been shown once the clip has played on to this position. */
const shownAt = (page: Page, position: number) => page<string>(`(async () => {
  await clip.play();
  await new Promise((resolve) => { clip.ontimeupdate = () => { if (clip.currentTime > ${position}) resolve(); }; });
  clip.pause();
  return ${OVERLAY_TEXT};
})()`);

/** What has been shown once the clip has played this long from this position. */
async function shownAfter(page: Page, position: number, seconds: number) {
  await page(`clip.currentTime = ${position}; undefined`);
  return shownAt(page, position + seconds);
}

/** Sound that is already downloaded has to be captioned before it is heard, and shown when the video gets there. */
async function checkAhead(path: string, { inFrame = false, improves = false } = {}) {
  const { page, popup } = await startCaptions(path);
  if (inFrame && !(await page<boolean>(`addPlayer('/ahead-mp4')`))) throw new Error('the player frame did not load');
  const lines = improves ? await improvedLines(popup) : await linesAhead(popup, 3);
  if (await page<string>(OVERLAY_TEXT)) throw new Error('a caption was shown before its time');
  console.log(lines.map(({ startSeconds, event }) => `${startSeconds!.toFixed(1)} s: ${event?.caption?.text}`).join('\n'));
  const first = await shownAfter(page, 0, lines[0]!.startSeconds! + 1);
  if (!(await hasLine(popup, lines[0]!, first))) throw new Error(`the first line was not shown in time: ${first}`);
  // The page lists the lines of its frames, but they are shown over their player.
  const onScreen = await page<string>(inFrame ? ON_SCREEN.replace('document.', `document.querySelector('iframe').contentDocument.`) : ON_SCREEN);
  if (!(await hasLine(popup, lines[0]!, onScreen))) throw new Error(`the first line is not on screen: ${onScreen}`);
  const later = lines.at(-1)!;
  const skipped = await shownAfter(page, later.startSeconds! + 0.5, 1);
  // The clip repeats its words, so those shown before the skip must not count.
  if (!(await hasLine(popup, later, skipped.slice(first.length)))) throw new Error(`nothing was shown after a skip: ${skipped}`);
  const live = (await popup<EngineEvent[]>('events')).filter(({ type }) => type === 'caption' || type === 'preview' || type === 'error');
  if (live.length > 0) throw new Error(`the sound was also captioned live: ${JSON.stringify(live).slice(0, 400)}`);
  console.log(`AHEAD OK (${path}): ${lines.length} lines before playing, shown in time, also after a skip`);
  await stopCaptions(popup);
}

/** Sends better words for a line the way the engine does, and waits until the page has dealt with them. */
function sendImproved(popup: Page, { type, stream, startSeconds, endSeconds, event }: EngineEvent, text: string) {
  const caption = { ...event!.caption, text, uncertain: false, parts: [{ start: 0 }] };
  const better = { target: 'ui', type, stream, startSeconds, endSeconds, event: { ...event, caption }, improved: true };
  return popup(`(async () => {
    const { state } = await chrome.storage.session.get('state');
    const inPage = async (func, ...args) =>
      (await chrome.scripting.executeScript({ target: { tabId: state.tabId }, func, args }))[0].result;
    // The extension's own listener was there first, so it has run when this one is called.
    await inPage((text) => {
      globalThis.improvedArrived = new Promise((resolve) => {
        setTimeout(() => resolve(false), 10000);
        chrome.runtime.onMessage.addListener((m) => { if (m.event?.event?.caption?.text === text) resolve(true); });
      });
    }, ${JSON.stringify(text)});
    chrome.runtime.sendMessage(${JSON.stringify(better)});
    if (!(await inPage(() => globalThis.improvedArrived))) throw new Error('better words did not reach the page');
  })()`);
}

/** Better words are shown when their line begins. They never change words on screen or bring back a line that is over. */
async function checkImproved() {
  const { page, popup } = await startCaptions('/ahead-improved');
  // The engine's own better words have all come by then, so they cannot take the place of the ones sent here.
  const [first, second] = (await improvedLines(popup)) as [EngineEvent, EngineEvent];
  let shown = await shownAfter(page, first.startSeconds!, 1);
  const words = await page<string>(ON_SCREEN);
  if (!(await hasLine(popup, first, words))) throw new Error(`the first line is not on screen: ${words}`);
  const expectNew = (now: string, expected: string, when: string) => {
    if (now !== shown + expected) throw new Error(`${when}, "${expected}" should be new on screen: ${now}; before: ${shown}`);
    shown = now;
  };

  await sendImproved(popup, first, 'Other words');
  await sendImproved(popup, second, 'Better words');
  const wordsNow = await page<string>(ON_SCREEN);
  if (wordsNow !== words) throw new Error(`the words on screen changed from "${words}" to "${wordsNow}"`);
  expectNew(await shownAt(page, second.startSeconds! + 1), 'Better words', 'in the second line');
  expectNew(await shownAfter(page, first.startSeconds!, 1), 'Other words', 'after a skip back');
  // The list has this line already.
  expectNew(await shownAt(page, second.startSeconds!), '', 'after the first line');
  const again = await page<string>(ON_SCREEN);
  if (!again.includes('Better words')) throw new Error(`the second line is not on screen again: ${again}`);
  await sendImproved(popup, first, 'Late words');
  // Playing on gives the page time to show them, if it wrongly would.
  expectNew(await shownAt(page, second.startSeconds! + 1), '', 'after better words for a line that is over');
  console.log('IMPROVED OK: better words wait for their line to begin, also after a skip back');
  await stopCaptions(popup);
}

/** Some players play each track from a new element. Captions have to move on to it from the one that is paused. */
async function checkNextTrack() {
  const { page, popup } = await startCaptions('/ahead-tracks');
  const first = await page<string>(`playTrack('audio/mp4; codecs="mp4a.40.2"', '/clip.m4a')`);
  await linesAhead(popup, 1, isOf(first));
  const second = await page<string>(`playTrack('audio/mpeg', '/clip.mp3')`);
  const line = (await linesAhead(popup, 1, isOf(second)))[0]!;
  const shown = await shownAfter(page, line.startSeconds!, 1);
  if (!(await hasLine(popup, line, shown))) throw new Error(`the second track's line was not shown: ${shown}`);
  console.log(`NEXT TRACK OK: ${line.event!.caption!.text}`);
  await stopCaptions(popup);
}

const STATUS_TEXT = `[...document.querySelectorAll('div[popover]')].map((host) => host.shadowRoot?.querySelector('.status')?.textContent).join('')`;

/** A page that was open before Earsight came: its track is captioned live, with a hint, and its next one is read ahead. */
async function checkOpenPage(opened: Page) {
  const { page, popup } = await startCaptions('/ahead-open', {}, opened);
  await page('appendNext()');
  const deadline = Date.now() + 10_000;
  while (!(await page<string>(STATUS_TEXT)).includes('Reload this page')) {
    if (Date.now() > deadline) throw new Error('the viewer was not told to reload the page');
  }
  const next = await page<string>(`playTrack('audio/mp4; codecs="mp4a.40.2"', '/clip.m4a')`);
  const line = (await linesAhead(popup, 1, isOf(next)))[0]!;
  console.log(`OPEN PAGE OK: told to reload, and the next track was read ahead: ${line.event?.caption?.text}`);
  await stopCaptions(popup);
}

/** What is read ahead for the player that plays must not end when a player in another frame loads or is gone. */
async function checkTwoFrames() {
  const { page, popup } = await startCaptions('/ahead-two-frames');
  await page(`addPlayer('/ahead-mp4').then(() => clip.play()).then(() => clip.pause())`);
  await linesAhead(popup, 1, isOf(await page<string>('clip.src')));
  await page(`addPlayer('/ahead-mp3-90s').then(() => clip.play())`);
  const isOfSecond = isOf(await page<string>('clip.src'));
  await linesAhead(popup, 1, isOfSecond);
  await page(`globalThis.second = clip; addPlayer('/ahead-mp4')`);
  const third = await page<string>('clip.src');
  await popup(`new Promise((resolve, reject) => {
    setTimeout(() => reject(new Error('a player that only loads was not refused')), 10000);
    const check = (m) => { if (m.type === 'ahead-refused' && m.stream === ${JSON.stringify(third)}) resolve(true); };
    events.forEach(check);
    chrome.runtime.onMessage.addListener(check);
  })`);
  // The first player goes on to sound that cannot be read ahead.
  await page(`new Promise((resolve) => {
    second.pause();
    const first = document.querySelector('iframe').contentWindow.clip;
    first.onloadedmetadata = () => resolve(true);
    first.src = '/clip.wav';
  })`);
  // The first half minute was handed over at once, so only later lines show that reading ahead goes on.
  await page(`second.currentTime = 20; undefined`);
  const line = (await linesAhead(popup, 1, (line) => isOfSecond(line) && line.startSeconds! > 40))[0]!;
  console.log(`TWO FRAMES OK: ${line.startSeconds!.toFixed(1)} s: ${line.event?.caption?.text}`);
  await stopCaptions(popup);
}

const settlesOn = (popup: Page, language: string) => popup(`new Promise((resolve, reject) => {
  setTimeout(() => reject(new Error('the language did not become ${language}')), 30000);
  const check = (m) => { if (m.type === 'language' && m.language === '${language}') resolve(true); };
  events.forEach(check);
  chrome.runtime.onMessage.addListener(check);
})`);

// Without an address on the web, the file cannot be read ahead.
const PLAY_ENGLISH = `fetch('/clip.mp3').then((response) => response.blob()).then((file) => {
  clip.src = URL.createObjectURL(file);
  return clip.play();
})`;

/** The next song may be in another language, also when it is captioned live. */
async function checkNextLanguage(name: string, path: string, playFrench: string, playEnglish: string) {
  const { page, popup } = await startCaptions(path);
  await page(playFrench);
  await settlesOn(popup, 'fr');
  await page(playEnglish);
  await settlesOn(popup, 'en');
  console.log(`LANGUAGE OK (${name}): French, then English for the next song`);
  await page('clip.pause()');
  await stopCaptions(popup);
}
const FRENCH_IN_FRAME = `addPlayer('/live-player').then(() => { clip.loop = true; return clip.play(); })`;
const checkFrameLanguage = () => checkNextLanguage('frame', '/live-frame', FRENCH_IN_FRAME, PLAY_ENGLISH);
const checkNewFrameLanguage = () =>
  checkNextLanguage(
    'new frame',
    '/live-new-frame',
    FRENCH_IN_FRAME,
    `document.querySelector('iframe').remove(); addPlayer('/early-player').then(() => clip.play())`,
  );
const checkUnmutedLanguage = () =>
  checkNextLanguage(
    'unmuted later',
    '/live-unmuted',
    'clip.loop = true; clip.play()',
    `clip.muted = true; ${PLAY_ENGLISH}.then(() => { clip.muted = false; })`,
  );

/** Of a file too long to keep whole, the part the viewer skips to has to be read ahead, and then the player's next file. */
async function checkLongFile() {
  const { page, popup } = await startCaptions('/ahead-file-long');
  await linesAhead(popup, 3);
  await page(`clip.currentTime = 60; undefined`);
  const lines = await linesAhead(popup, 2, ({ startSeconds }) => startSeconds! >= 60);
  await page(`clip.src = '/clip-90s.mp3'; clip.play()`);
  await linesAhead(popup, 1, isOf(`${SITE}/clip-90s.mp3`));
  console.log(`LONG FILE OK: ${lines.map(({ startSeconds }) => `${startSeconds!.toFixed(1)} s`).join(', ')}, and the next file`);
  await stopCaptions(popup);
}

/** Each check has a page of its own: captions start on the first tab with that address. */
async function startProtected(path: string, settings: Record<string, unknown> = {}) {
  const { page, popup } = await startCaptions(path, settings);
  if (!(await page<boolean>('ready'))) throw new Error('the player got no DRM keys');
  return { page, popup };
}

/** Plays the clip and returns its first line on screen, and how many seconds after play it came. */
async function firstLine(page: Page) {
  const playedAt = await page<number>('clip.play().then(() => Date.now())');
  while (Date.now() - playedAt < 14_000) {
    // Not from the list, which still has the lines from before a new start.
    const text = await page<string>(FINISHED_ON_SCREEN);
    if (text.toLowerCase().includes('bonsoir')) return { text, after: (Date.now() - playedAt) / 1000 };
  }
  throw new Error('the first line was not shown within 14 s of play');
}

/** The viewer can turn off that protected music gets ahead. It is then captioned live. */
async function checkDelayOff() {
  const { page, popup } = await startProtected('/delay', { playProtectedLate: false });
  const { text, after } = await firstLine(page);
  if (after > 5) throw new Error(`the first line came ${after.toFixed(1)} s after play`);
  console.log(`DELAY OFF OK: the first line came ${after.toFixed(1)} s after play: ${text}`);
  await stopCaptions(popup);
}

/** A protected player runs fast until its lines come before they are heard, though the page sets its own speed meanwhile. */
async function checkHeadStart() {
  const [line, lineSeconds] = ['To capture a regiment', 40.3];
  const { page, popup } = await startProtected('/delay-ahead');
  const playedAt = await page<number>('clip.play().then(() => Date.now())');
  const speedFrom = (position: number) => page<number>(`(async () => {
    const reach = (seconds) => new Promise((resolve) => { clip.ontimeupdate = () => { if (clip.currentTime >= seconds) resolve(performance.now()); }; });
    const from = await reach(${position});
    clip.playbackRate = 1;
    const start = clip.currentTime;
    const to = await reach(start + 3);
    return (clip.currentTime - start) / ((to - from) / 1000);
  })()`);
  const speeds = [await speedFrom(2)];
  await page('clip.muted = true; undefined');
  speeds.push(await speedFrom(0));
  await page('clip.muted = false; undefined');
  speeds.push(await speedFrom(0), await speedFrom(34));
  const ran = speeds.map((speed) => speed.toFixed(1)).join(', ');
  if (ran !== '1.5, 1.0, 1.5, 1.0') throw new Error(`the player's speed at first, muted, unmuted and later: ${ran}`);
  let text = '';
  while (!text.includes(line)) {
    if (Date.now() - playedAt > 45_000) throw new Error(`the line was not shown: ${text}`);
    text = await page<string>(OVERLAY_TEXT);
  }
  // What is heard starts about a quarter of a second after play.
  const early = lineSeconds + 0.25 - (Date.now() - playedAt) / 1000;
  if (early < 0 || early > 1.5) throw new Error(`the line was shown ${early.toFixed(1)} s before it is heard`);
  if (!text.includes('LibriVox')) throw new Error(`the first lines are missing: ${text}`);
  // Its player runs ahead of what is heard, so lines only have the time of day, in parentheses.
  const timed = (await listedLines(page)).filter(({ time, canJump }) => canJump || !time.startsWith('('));
  if (timed.length > 0) throw new Error(`lines of protected music have a time in the video: ${JSON.stringify(timed)}`);
  console.log(`HEAD START OK: speed at first, muted, unmuted and later: ${ran}; a line was shown ${early.toFixed(1)} s before it is heard`);
  await stopCaptions(popup);
}

/** When a protected player ends, what it is ahead by is still to be heard, and so are the last lines. */
async function checkEnd() {
  const { page, popup } = await startProtected('/delay-end');
  const playedAt = await page<number>('clip.play().then(() => Date.now())');
  let text = '';
  while (!text.includes('concert')) {
    if (Date.now() - playedAt > 15_000) throw new Error(`the last line was not shown after the end: ${text}`);
    text = await page<string>(OVERLAY_TEXT);
  }
  if (!(await page<boolean>('clip.ended'))) throw new Error('the clip had not ended yet');
  console.log(`END OK: the last line came ${((Date.now() - playedAt) / 1000).toFixed(1)} s after play, after the player ended`);
  await stopCaptions(popup);
}

/** The sound of a protected video must stay with its picture. */
async function checkPicture() {
  const { page, popup } = await startProtected('/delay-picture');
  if (!(await page<number>('clip.play().then(() => clip.videoWidth)'))) throw new Error('the clip has no picture');
  await page('clip.pause(); clip.currentTime = 0; undefined');
  const { text, after } = await firstLine(page);
  if (after > 5) throw new Error(`the first line of a protected video came ${after.toFixed(1)} s after play`);
  console.log(`PICTURE OK: the first line came ${after.toFixed(1)} s after play: ${text}`);
  await stopCaptions(popup);
}

/** The sound of the next page must not wait for the protected player of the page before it. */
async function checkLeaving(player: 'paused' | 'playing') {
  const { page, popup } = await startProtected(`/delay-${player}`);
  // It plays silently, so that none of its words can show up on the next page.
  await page(`new Promise((resolve) => {
    clip.volume = 0;
    clip.ontimeupdate = () => { if (clip.currentTime > 1) resolve(true); };
    clip.play();
  })`);
  if (player === 'paused') await page('new Promise((resolve) => { clip.onpause = () => resolve(true); clip.pause(); })');
  await page.goTo(`${SITE}/after-${player}`);
  const { text, after } = await firstLine(page);
  if (after > 5) throw new Error(`after leaving a ${player} protected player, the first line came ${after.toFixed(1)} s after play`);
  console.log(`LEAVING OK (${player}): the first line came ${after.toFixed(1)} s after play: ${text}`);
  await stopCaptions(popup);
}

async function findEngine() {
  const { targetInfos } = await browser.send<{ targetInfos: { targetId: string; url: string }[] }>('Target.getTargets');
  return targetInfos.find(({ url }) => url.endsWith('/offscreen.html'));
}

async function attachEngine(): Promise<string> {
  const engine = await findEngine();
  if (!engine) throw new Error('the engine is not running');
  return attach(engine.targetId);
}

/** The workers that detect speech, in the order they started. Those that start later are added. */
async function watchSpeechWorkers(): Promise<string[]> {
  const engine = await attachEngine();
  const workers: string[] = [];
  // Workers can only be reached through the page that started them.
  browser.events.on('Target.attachedToTarget', (worker: { sessionId: string; targetInfo: { url: string } }) => {
    if (worker.targetInfo.url.endsWith('/speech-worker.js')) workers.push(worker.sessionId);
  });
  const options = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true };
  await browser.send('Target.setAutoAttach', options, engine);
  return workers;
}

/** From now on, the worker fails when it hands sound to the Rust code. */
async function breakWorker(worker: string | undefined) {
  if (!worker) throw new Error('the speech worker is not running');
  await evaluateIn(worker)(`Float32Array.prototype.set = () => { throw new Error('broken by the test'); }; undefined`);
}

/** Captions must end by themselves, and the viewer must be told why. */
async function failsVisibly(page: Page, popup: Page, problem: string) {
  const isTold = async () => (await page<string>(STATUS_TEXT)).includes(problem);
  const hasStopped = () => popup<boolean>(`chrome.storage.session.get('state').then(({ state }) => state.phase === 'stopped')`);
  const deadline = Date.now() + 10_000;
  while (!(await isTold()) || !(await hasStopped())) {
    if (Date.now() > deadline) throw new Error(`captions did not stop with this message: ${problem}`);
  }
}

/** After speech detection crashed, or could not even load, a new start has to work without reloading the extension. */
async function checkCrash() {
  const { page, popup } = await startCaptions('/crash');
  const [worker] = await watchSpeechWorkers();
  await breakWorker(worker);
  await page('clip.play().then(() => clip.pause())');
  await failsVisibly(page, popup, 'Speech detection failed');
  const failedAt = Date.now();
  const { popup: afterCrash } = await startCaptions('/crash', {}, page);
  await firstLine(page);
  await page(`globalThis.host = document.querySelector('div[popover]'); undefined`);
  while (Date.now() - failedAt < 9_000) {
    if (!(await page<boolean>('host.isConnected'))) throw new Error('the message about the crash took the new captions with it');
  }
  await stopCaptions(afterCrash);

  const file = join(EXTENSION, 'speech-worker.js');
  await afterCrash('chrome.offscreen.closeDocument()');
  await rename(file, `${file}.away`);
  try {
    // The start itself may already fail with the message that is checked next.
    await startCaptions('/crash', {}, page).catch(() => undefined);
    await failsVisibly(page, afterCrash, 'Speech detection failed');
  } finally {
    await rename(`${file}.away`, file);
  }
  const { popup: afterwards } = await startCaptions('/crash', {}, page);
  await page('clip.pause(); clip.currentTime = 0; undefined');
  const { text } = await firstLine(page);
  console.log(`CRASH OK: told twice, and captioned after each new start: ${text}`);
  await stopCaptions(afterwards);
}

/** Changes, once, how the engine closes the sound of the tab. `body` closes it with `close.call(this)`. */
async function changeNextClose(body: string) {
  const engine = evaluateIn(await attachEngine());
  await engine(`(() => {
    const { close } = AudioContext.prototype;
    AudioContext.prototype.close = async function () {
      AudioContext.prototype.close = close;
      ${body}
    };
  })()`);
  return engine;
}

/** The first event of this type since the popup opened, also if it still has to come. */
const firstEvent = (popup: Page, type: string) => popup<EngineEvent>(`new Promise((resolve, reject) => {
  setTimeout(() => reject(new Error('the engine did not report: ${type}')), 20000);
  const check = (m) => { if (m.type === '${type}') resolve(m); };
  events.forEach(check);
  chrome.runtime.onMessage.addListener(check);
})`);

/** When the sound of the tab cannot be closed properly, captions still end, say why, and can be started again. */
async function checkFailedStop() {
  const { page, popup } = await startCaptions('/failed-stop');
  // It is really closed, so closing it a second time would fail as well.
  await changeNextClose(`await close.call(this); throw new Error('broken by the test');`);
  await stopCaptions(popup);
  await firstEvent(popup, 'stopped');
  await failsVisibly(page, popup, 'broken by the test');
  const { popup: afterwards } = await startCaptions('/failed-stop', {}, page);
  const { text } = await firstLine(page);
  console.log(`FAILED STOP OK: told, and captioned after the next start: ${text}`);
  await stopCaptions(afterwards);
}

/** A crash while another start already waits ends only the captions that were running. */
async function checkCrashBesideStart() {
  const { popup } = await startCaptions('/crash-beside-start');
  const next = await openPage(`${SITE}/start-beside-crash`);
  const [worker] = await watchSpeechWorkers();
  const engine = await changeNextClose(`
    isClosing.resolve(true);
    await mayClose.promise;
    await close.call(this);
  `);
  await engine(`globalThis.isClosing = Promise.withResolvers(); globalThis.mayClose = Promise.withResolvers(); undefined`);
  // `startCaptions` would take the message about the crash for its own.
  await popup(`chrome.tabs.query({}).then((tabs) => {
    const tab = tabs.find(({ url }) => url === '${SITE}/start-beside-crash');
    globalThis.started = chrome.runtime.sendMessage({ target: 'background', type: 'start', tabId: tab.id });
  })`);
  await engine(`new Promise((resolve, reject) => {
    setTimeout(() => reject(new Error('the second start did not close the first captions')), 10000);
    isClosing.promise.then(resolve);
  })`);
  await breakWorker(worker);
  await firstEvent(popup, 'error');
  await engine('mayClose.resolve(); undefined');
  const reply = await popup<{ ok: boolean; message?: string }>('started');
  if (!reply.ok) throw new Error(`the start beside a crash failed: ${reply.message}`);
  await next('clip.loop = true; clip.play()');
  // The page is told nothing after such a start, because the end of the first captions came after it.
  const { caption } = await firstEvent(popup, 'caption');
  console.log(`CRASH BESIDE START OK: the new captions went on: ${caption!.text}`);
  await next('clip.pause()');
  await stopCaptions(popup);
}

/** A reset of the graphics card, as by its driver or by sleep, must not need a reload of the extension. */
async function checkLostGpu() {
  const { page, popup } = await startCaptions('/gpu');
  await page('clip.play(); undefined');
  await browser.send('Browser.crashGpuProcess');
  await failsVisibly(page, popup, 'The graphics card was reset');
  await page('clip.pause(); clip.currentTime = 0; undefined');
  const { popup: afterwards } = await startCaptions('/gpu', {}, page);
  await firstLine(page);
  await stopCaptions(afterwards);

  // While captions are off, the viewer should not notice it at all. The engine closes itself as soon as it does.
  await browser.send('Browser.crashGpuProcess');
  const deadline = Date.now() + 10_000;
  while (await findEngine()) {
    if (Date.now() > deadline) throw new Error('the engine stayed open with a lost graphics card');
  }
  await page('clip.pause(); clip.currentTime = 0; undefined');
  const { popup: later } = await startCaptions('/gpu', {}, page);
  const { text } = await firstLine(page);
  console.log(`LOST GPU OK: told while captions ran, and captioned after each new start: ${text}`);
  await stopCaptions(later);
}

/** Measures what the engine sends to the speakers, and tells the popup when a capture begins and ends. */
async function watchSound(popup: Page) {
  await popup(`globalThis.captures = []; chrome.runtime.onMessage.addListener((m) => { if (m.target === 'test') captures.push(m); }); undefined`);
  const engine = evaluateIn(await attachEngine());
  await engine(`(() => {
    const meters = [];
    const sound = (globalThis.sound = { peak: 0, longestGap: 0, readAt: performance.now() });
    sound.read = () => {
      // A meter holds the last 0.68 s, so a longer gap between two readings would miss sound.
      sound.longestGap = Math.max(sound.longestGap, performance.now() - sound.readAt);
      sound.readAt = performance.now();
      for (const meter of meters) {
        const samples = new Float32Array(meter.fftSize);
        meter.getFloatTimeDomainData(samples);
        for (const sample of samples) sound.peak = Math.max(sound.peak, Math.abs(sample));
      }
    };
    setInterval(sound.read, 100);
    const { connect } = AudioNode.prototype;
    AudioNode.prototype.connect = function (to, ...rest) {
      if (to instanceof AudioDestinationNode) {
        const meter = new AnalyserNode(this.context, { fftSize: 32768 });
        connect.call(this, meter);
        meters.push(meter);
      }
      return connect.call(this, to, ...rest);
    };
    const tell = (type) => void chrome.runtime.sendMessage({ target: 'test', type, at: Date.now() }).catch(() => undefined);
    const { getUserMedia } = MediaDevices.prototype;
    MediaDevices.prototype.getUserMedia = function (...args) {
      tell('begins');
      return getUserMedia.apply(this, args);
    };
    const { stop } = MediaStreamTrack.prototype;
    MediaStreamTrack.prototype.stop = function () {
      tell('ends');
      return stop.call(this);
    };
  })()`);
  return engine;
}

/** Notes when Earsight mutes and unmutes tabs. The tab in `mutedByViewer` looks as if the viewer had muted it. */
async function watchMutes() {
  const { targetInfos } = await browser.send<{ targetInfos: { targetId: string; url: string }[] }>('Target.getTargets');
  const worker = targetInfos.find(({ url }) => url === `chrome-extension://${id}/background.js`);
  if (!worker) throw new Error('the service worker is not running');
  const background = evaluateIn(await attach(worker.targetId));
  await background(`(() => {
    globalThis.mutes = [];
    const { update, query } = chrome.tabs;
    chrome.tabs.update = async (tabId, changes) => {
      const tab = await update.call(chrome.tabs, tabId, changes);
      if ('muted' in changes) mutes.push({ tabId, muted: changes.muted, at: Date.now() });
      return tab;
    };
    chrome.tabs.query = async (filter) => {
      const tabs = await query.call(chrome.tabs, filter);
      return tabs.map((tab) => (tab.id === globalThis.mutedByViewer ? { ...tab, mutedInfo: { muted: true, reason: 'user' } } : tab));
    };
    if (chrome.tabs.update === update || chrome.tabs.query === query) throw new Error('the changes of tabs cannot be watched');
  })()`);
  return background;
}

/** With the switch on, nothing is heard of a captioned tab, and captions still come. */
async function checkSilent() {
  const page = await openPage(`${SITE}/silent`);
  // The engine is there after this, and can be measured from the first moment of the next start.
  const { popup } = await startCaptions('/silent', {}, page);
  await stopCaptions(popup);
  const engine = await watchSound(popup);
  const background = await watchMutes();
  const tabAt = (path: string) => popup<number>(`chrome.tabs.query({}).then((tabs) => tabs.find(({ url }) => url === '${SITE}${path}').id)`);
  const isMuted = (tabId: number) => popup<boolean>(`chrome.tabs.get(${tabId}).then(({ mutedInfo }) => mutedInfo.muted)`);
  const setSwitch = (silent: boolean) => popup(`chrome.storage.local.set({ silent: ${silent} })`);
  const becomes = async (tabId: number, muted: boolean, when: string) => {
    const deadline = Date.now() + 5_000;
    while ((await isMuted(tabId)) !== muted) {
      if (Date.now() > deadline) throw new Error(`the tab is ${muted ? 'not muted' : 'still muted'} ${when}`);
    }
  };
  const peakBecomes = async (heard: boolean, when: string) => {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const peak = await engine<number>('sound.peak = 0; new Promise((resolve) => setTimeout(() => resolve(sound.peak), 1500))');
      if (heard ? peak > 0.01 : peak === 0) return peak;
      if (Date.now() > deadline) throw new Error(`the peak is ${peak} ${when}`);
    }
  };
  const tab = await tabAt('/silent');
  /** The page plays aloud where the tab is not muted outside of a capture, which the engine cannot measure. */
  const expectMutedAt = async (type: 'begins' | 'ends', when: string) => {
    const at = await popup<number | undefined>(`captures.findLast((m) => m.type === '${type}')?.at`);
    if (at === undefined) throw new Error(`no capture ${type} ${when}`);
    const mutes = await background<{ tabId: number; muted: boolean; at: number }[]>('mutes');
    const last = mutes.findLast((mute) => mute.tabId === tab && mute.at <= at);
    if (!last?.muted) throw new Error(`the tab was not muted before the capture ${type} ${when}`);
  };

  // It plays already, so that sound from the first moment would be measured.
  await page('clip.loop = true; clip.play()');
  const { popup: second } = await startCaptions('/silent', { silent: true }, page);
  await expectMutedAt('begins', 'at the start');
  const { text } = await firstLine(page);
  const silence = await engine<{ peak: number; longestGap: number }>('sound.read(); ({ peak: sound.peak, longestGap: sound.longestGap })');
  if (silence.peak > 0) throw new Error(`with the switch on, sound was heard with a peak of ${silence.peak}`);
  if (silence.longestGap > 600) throw new Error(`the sound was not measured for ${silence.longestGap} ms`);
  await setSwitch(false);
  const heard = await peakBecomes(true, 'after the switch was turned off');
  await becomes(tab, false, 'after the switch was turned off');
  await setSwitch(true);
  await peakBecomes(false, 'after the switch was turned on');
  await becomes(tab, true, 'after the switch was turned on');
  // As the viewer can in the browser. Stopping has to mute it again, before the page plays aloud.
  await popup(`chrome.tabs.update(${tab}, { muted: false })`);
  await background(`mutes.push({ tabId: ${tab}, muted: false, at: Date.now() }); undefined`);
  await stopCaptions(second);
  await expectMutedAt('ends', 'at Stop');
  await becomes(tab, true, 'after Stop');
  console.log(`SILENT OK: captioned with a peak of 0, heard with ${heard.toFixed(2)} after the switch was turned off: ${text}`);

  // Not with `startCaptions`, which clears the settings first and so gives every tab its sound back.
  const captionBriefly = async (tabId: number) => {
    const reply = await popup<{ ok: boolean; message?: string }>(
      `chrome.runtime.sendMessage({ target: 'background', type: 'start', tabId: ${tabId} })`,
    );
    if (!reply.ok) throw new Error(`start failed: ${reply.message}`);
    await stopCaptions(popup);
  };
  await openPage(`${SITE}/silent-next`);
  const nextTab = await tabAt('/silent-next');
  await captionBriefly(nextTab);
  await openPage(`${SITE}/silent-viewer`);
  const viewersTab = await tabAt('/silent-viewer');
  await background(`globalThis.mutedByViewer = ${viewersTab}; undefined`);
  await captionBriefly(viewersTab);
  for (const each of [tab, nextTab]) await becomes(each, true, 'after others were captioned');
  await setSwitch(false);
  for (const each of [tab, nextTab]) await becomes(each, false, 'after the switch was turned off while stopped');
  // Answered only once the switch has been followed for every tab.
  await popup(`chrome.runtime.sendMessage({ target: 'background', type: 'stop' })`);
  const changed = await background<boolean>(`mutes.some(({ tabId }) => tabId === ${viewersTab})`);
  if (changed) throw new Error('a tab that the viewer muted was changed');
  console.log('SILENT OK: two tabs got their sound back while stopped, and one that the viewer muted was left alone');

  // Captions that end by themselves must not let the page play aloud either.
  const { popup: crashing } = await startCaptions('/silent', { silent: true }, page);
  const [worker] = await watchSpeechWorkers();
  await breakWorker(worker);
  await failsVisibly(page, crashing, 'Speech detection failed');
  await expectMutedAt('ends', 'after a crash');
  await becomes(tab, true, 'after a crash');
  const { popup: losing } = await startCaptions('/silent', { silent: true }, page);
  await browser.send('Browser.crashGpuProcess');
  await failsVisibly(page, losing, 'The graphics card was reset');
  await expectMutedAt('ends', 'after the graphics card was lost');
  await becomes(tab, true, 'after the graphics card was lost');
  await page('clip.pause()');
  console.log('SILENT OK: muted before the capture ended, also after a crash and a lost graphics card');

  const isTold = async (place: string, words: string, name: string) => {
    const deadline = Date.now() + 20_000;
    while (!(await quiet<string>(STATUS_TEXT.replace('document.', place))).includes(words)) {
      if (Date.now() > deadline) throw new Error(`the viewer was not told about ${name}`);
    }
  };
  const quiet = await openPage(`${SITE}/silent-volume`);
  const { popup: withoutVolume } = await startCaptions('/silent-volume', { silent: true }, quiet);
  await quiet('clip.volume = 0; clip.play()');
  await isTold('document.', 'You will not hear it', 'a player with volume 0');
  await stopCaptions(withoutVolume);
  await quiet.goTo(`${SITE}/silent-frame`);
  const { popup: inFrame } = await startCaptions('/silent-frame', {}, quiet);
  if (!(await quiet<boolean>(`addPlayer('/silent-player')`))) throw new Error('the player frame did not load');
  await quiet(`clip.muted = true; ${PLAY_ENGLISH}`);
  await isTold(`document.querySelector('iframe').contentDocument.`, 'Keep captioned tabs silent', 'a muted player in a frame');
  console.log('SILENT OK: told about a player with volume 0 and a muted one in a frame');
  await stopCaptions(inFrame);
}

/** When only reading ahead crashes, the sound is captioned live instead. */
async function checkAheadCrash() {
  const workers = await watchSpeechWorkers();
  const { page, popup } = await startCaptions('/ahead-crash');
  await linesAhead(popup, 1);
  // The first one listens to the tab.
  await breakWorker(workers[1]);
  await page('clip.currentTime = 40; clip.play()');
  const text = await popup<string>(`new Promise((resolve, reject) => {
    setTimeout(() => reject(new Error('no live captions after reading ahead crashed')), 15000);
    const check = (m) => {
      if (m.type === 'caption') resolve(m.caption.text);
      if (m.type === 'error') reject(new Error(m.message));
    };
    events.forEach(check);
    chrome.runtime.onMessage.addListener(check);
  })`);
  console.log(`AHEAD CRASH OK: captioned live instead: ${text}`);
  await stopCaptions(popup);
}

/** The first line is on screen and the clip is paused: it has to stay, and to leave once the clip plays on. */
async function staysWhilePaused(page: Page, name: string) {
  // The clip can repeat its words, so this follows the line itself.
  const found = await page<boolean>(`(() => {
    const phrases = document.querySelector('div[popover]').shadowRoot.querySelectorAll('.phrases .phrase');
    globalThis.line = [...phrases].find((phrase) => phrase.textContent.toLowerCase().includes('bonsoir'));
    return line !== undefined;
  })()`);
  if (!found) throw new Error(`${name}: the first line is not on screen: ${await page<string>(ON_SCREEN)}`);
  // Without the pause, a line this short leaves after 5 to 8 s.
  await page('new Promise((resolve) => setTimeout(resolve, 12000))');
  if (!(await page<boolean>('line.isConnected && line.checkVisibility()'))) {
    throw new Error(`${name}: the line left during the pause; on screen: ${await page<string>(ON_SCREEN)}`);
  }
  await page('clip.play()');
  const deadline = Date.now() + 25_000;
  while (await page<boolean>('line.isConnected')) {
    if (Date.now() > deadline) throw new Error(`${name}: the line stayed after the clip played on`);
  }
  console.log(`PAUSE OK (${name}): the line stayed for 12 s of pause, and left after it`);
}

/** Viewers pause to read. The words must stay, also when their player is in a frame and the page shows them. */
async function checkPause() {
  const ahead = await startCaptions('/ahead-pause');
  const [first] = await linesAhead(ahead.popup, 1);
  await shownAfter(ahead.page, first!.startSeconds!, 1);
  await staysWhilePaused(ahead.page, 'read ahead');
  await stopCaptions(ahead.popup);

  const live = await startCaptions('/live-pause');
  if (!(await live.page<boolean>(`addPlayer('/live-player')`))) throw new Error('the player frame did not load');
  await firstLine(live.page);
  await live.page('clip.pause()');
  await staysWhilePaused(live.page, 'live in a frame');
  await stopCaptions(live.popup);
}

/** The next live words must not take the place of the end of a caption that is too long for the bar. */
async function checkLongCaption() {
  const { page, popup } = await startCaptions('/long-caption');
  const send = async (event: Record<string, unknown>, words: string) => {
    await popup(`chrome.runtime.sendMessage(${JSON.stringify({ target: 'ui', ...event })}); undefined`);
    const deadline = Date.now() + 5_000;
    while (!(await page<string>(ON_SCREEN)).includes(words)) {
      if (Date.now() > deadline) throw new Error(`"${words}" did not reach the page`);
    }
  };
  const sendPreview = (text: string) =>
    send({ type: 'preview', preview: { text, stableLength: 0, latencyMs: 0 } }, text);
  const sendCaption = (start: string, end: string) => {
    const text = `${start} ${'and then we went on along the river to the next village, '.repeat(6)}${end}.`;
    const caption = { text, uncertain: false, language: 'en', parts: [{ start: 0 }], startSeconds: 0, durationSeconds: 8, latencyMs: 0 };
    return send({ type: 'caption', caption }, start);
  };
  const expectEnd = async (end: string, name: string) => {
    await page('new Promise((resolve) => setTimeout(resolve, 1000))');
    await sendPreview(`After ${end}`);
    const shown = await page<string>(ON_SCREEN);
    await page.screenshot(`long-caption-${end}`);
    if (!shown.includes(`${end}.`)) throw new Error(`the end of a long caption ${name} was not shown: ${shown}`);
  };

  await sendCaption('Yesterday', 'midnight');
  const firstPage = await page<string>(ON_SCREEN);
  if (firstPage.includes('midnight')) throw new Error('the caption fits in the bar, so this proves nothing');
  await expectEnd('midnight', 'without live words');
  await sendPreview('Tomorrow we went');
  await sendCaption('Tomorrow', 'sunrise');
  await expectEnd('sunrise', 'after its live words');
  console.log('LONG CAPTION OK: its end is shown before the next live words, with and without live words of its own');
  await stopCaptions(popup);
}

/** The last captions can still come after the reason why captions stopped, and must not take it away. */
async function checkCrashReason() {
  const { page, popup } = await startCaptions('/crash-reason');
  const reason = 'Speech detection failed, so captions stopped. Start them again. (sent by the test)';
  const send = (...sent: Record<string, unknown>[]) =>
    popup(`for (const event of ${JSON.stringify(sent)}) chrome.runtime.sendMessage({ target: 'ui', ...event }); undefined`);
  const isTold = async () => (await page<string>(STATUS_TEXT)).includes(reason);
  const becomes = async (told: boolean, problem: string) => {
    const deadline = Date.now() + 10_000;
    while ((await isTold()) !== told) {
      if (Date.now() > deadline) throw new Error(problem);
    }
  };
  await send({ type: 'error', message: reason });
  await becomes(true, 'the reason was not shown');
  await send({ type: 'listening' });
  await becomes(false, 'the reason stayed although captions run again');

  const text = 'These words came late.';
  const caption = { text, uncertain: false, language: 'en', parts: [{ start: 0 }], startSeconds: 0, durationSeconds: 2, latencyMs: 5000 };
  await send({ type: 'error', message: reason }, { type: 'caption', caption }, { type: 'stopped' });
  await failsVisibly(page, popup, reason);
  await page('new Promise((resolve) => setTimeout(resolve, 2000))');
  if (!(await isTold())) throw new Error('the reason had left 2 s after captions stopped');
  if (!(await page<string>(ON_SCREEN)).includes(text)) throw new Error('the late words were not shown beside the reason');
  await page.screenshot('crash-reason');
  await becomes(false, 'the reason stayed for good after captions stopped');
  console.log('CRASH REASON OK: it stayed beside late words, and left by itself');
  // Only the page was told that captions stopped.
  await stopCaptions(popup);
}

/** A player the viewer muted is captioned on, also in its next song and during a pause. */
async function checkMutedAhead() {
  const { page, popup } = await startCaptions('/ahead-muted');
  const [first, second, third] = (await linesAhead(popup, 3)) as [EngineEvent, EngineEvent, EngineEvent];
  const heard = await shownAfter(page, 0, first.startSeconds! + 1);
  await page('clip.play().then(() => { clip.muted = true; })');
  // The clip repeats its words, so those shown while it was heard must not count.
  const shown = (await shownAt(page, third.startSeconds! + 1)).slice(heard.length);
  for (const line of [second, third]) {
    if (!(await hasLine(popup, line, shown))) throw new Error(`a line of a muted player was not shown: ${line.event?.caption?.text}; shown: ${shown}`);
  }
  await staysWhilePaused(page, 'muted');
  await stopCaptions(popup);

  const next = await startCaptions('/ahead-muted-next');
  await linesAhead(next.popup, 1);
  await next.page(`clip.play().then(() => { clip.muted = true; clip.src = '/clip-90s.mp3'; return clip.play(); })`);
  const isOfNext = isOf(`${SITE}/clip-90s.mp3`);
  await linesAhead(next.popup, 1, isOfNext);
  await next.popup(`globalThis.searches = 0; chrome.runtime.onMessage.addListener((m) => { if (m.type === 'redetect') searches++; }); undefined`);
  await next.page('clip.muted = false; clip.currentTime = 40; undefined');
  // By the time this line comes, a new search would have begun.
  const [line] = await linesAhead(next.popup, 1, (line) => isOfNext(line) && line.startSeconds! > 45);
  if (await next.popup<number>('searches')) throw new Error('unmuting made the captions forget their language');
  console.log(`MUTED OK: lines went on, also in the next song: ${line!.event?.caption?.text}`);
  await stopCaptions(next.popup);
}

/** A muted video nobody asked for is not captioned, and the viewer is told why. A player that is heard goes before it. */
async function checkMuted() {
  await checkMutedAhead();
  const { page, popup } = await startCaptions('/muted');
  // The main video at the start counts as asked for, so this one has to come later.
  await page('captionsOn.then(addMuted)');
  const deadline = Date.now() + 10_000;
  while (!(await page<string>(STATUS_TEXT)).includes('This video is muted')) {
    if (Date.now() > deadline) throw new Error('the viewer was not told that the video is muted');
  }
  await page.screenshot('muted');
  const lines = (await popup<EngineEvent[]>('events')).filter(({ type }) => type === 'upcoming');
  if (lines.length > 0) throw new Error(`a muted video nobody asked for was captioned: ${JSON.stringify(lines).slice(0, 400)}`);

  await page('silent.muted = false; undefined');
  await linesAhead(popup, 1);
  await page('silent.muted = true; undefined');
  if (!(await page<boolean>(`addPlayer('/live-player')`))) throw new Error('the player frame did not load');
  const { text } = await firstLine(page);
  console.log(`MUTED OK: told why there were no captions, and a player that is heard was captioned instead: ${text}`);
  await stopCaptions(popup);
}

/** A player that was read ahead and is paused must not keep one in another frame from being captioned live. */
async function checkBesidePaused() {
  const { page, popup } = await startCaptions('/live-beside-paused');
  await page('captionsOn.then(addMuted).then(() => { silent.muted = false; })');
  await linesAhead(popup, 1);
  await page('silent.pause()');
  if (!(await page<boolean>(`addPlayer('/live-player')`))) throw new Error('the player frame did not load');
  const { after } = await firstLine(page);
  const live = (await popup<EngineEvent[]>('events')).filter(({ type }) => type === 'preview' || type === 'caption');
  if (live[0]?.type !== 'preview') throw new Error('the first phrase of the player in the frame had no live words');
  console.log(`BESIDE PAUSED OK: a player in a frame was captioned after ${after.toFixed(1)} s, with live words before`);
  await stopCaptions(popup);
}

/** The page's own captions are hidden while there are ours, and come back when a muted player leaves nothing to caption. */
async function checkOwnTracks() {
  const { page, popup } = await startCaptions('/live-tracks');
  await page(`globalThis.track = clip.addTextTrack('captions'); track.mode = 'showing'; undefined`);
  await firstLine(page);
  const mode = () => page<string>('track.mode');
  if ((await mode()) !== 'hidden') throw new Error("the page's own captions were not hidden");
  await page('clip.muted = true; clip.currentTime = 0; clip.play()');
  const deadline = Date.now() + 10_000;
  while ((await mode()) !== 'showing') {
    if (Date.now() > deadline) throw new Error("the page's own captions did not come back for a muted player");
  }
  console.log("OWN TRACKS OK: the page's captions were hidden beside ours, and came back for a muted player");
  await stopCaptions(popup);
}

/** With only a few seconds in hand, captions read ahead would come late, so the sound is captioned live. */
async function checkThinBuffer() {
  const { page, popup } = await startCaptions('/thin-buffer');
  const shownLive = await shownAt(page, 20);
  const events = await popup<EngineEvent[]>('events');
  const live = events.find(({ type }) => type === 'caption')?.caption;
  if (!live || !shownLive.includes(live.text)) throw new Error(`no live caption was shown with 4 s in hand: ${shownLive}`);
  // The player is given a few seconds to fill up first.
  const late = events.filter(({ type, startSeconds }) => type === 'upcoming' && startSeconds! > 10);
  if (late.length > 0) throw new Error(`4 s in hand were read ahead: ${JSON.stringify(late).slice(0, 400)}`);

  await page('secondsInHand = 30; clip.play()');
  const line = (await linesAhead(popup, 1, ({ startSeconds }) => startSeconds! > 25))[0]!;
  const countLive = () => popup<number>(`events.filter(({ type }) => type === 'caption').length`);
  const liveBefore = await countLive();
  const shown = (await shownAt(page, line.startSeconds! + 1)).slice(shownLive.length);
  if (!(await hasLine(popup, line, shown))) throw new Error(`with 30 s in hand, a line was not shown in time: ${shown}`);
  if ((await countLive()) > liveBefore) throw new Error('with 30 s in hand, the sound was also captioned live');
  console.log(`THIN BUFFER OK: live with 4 s in hand: ${live.text}; read ahead with 30 s: ${line.event?.caption?.text}`);
  await stopCaptions(popup);
}

interface ListedLine {
  /** Only of the first line of a video. */
  title?: string;
  time: string;
  text: string;
  canJump: boolean;
}

const PANEL = `document.querySelector('div[popover]')?.shadowRoot`;
const isListOpen = (page: Page) => page<boolean>(`${PANEL}?.querySelector('.transcript').checkVisibility() === true`);
const listedLines = (page: Page) => page<ListedLine[]>(`[...${PANEL}.querySelectorAll('.row')].map((row) => {
  const time = row.querySelector('.time');
  const { textContent: text } = row.querySelector('.phrase');
  return { title: row.dataset.title, time: time.dataset.time, text, canJump: time.localName === 'button' };
})`);

/** Presses Tab until the focus is on what this selector names. */
async function tabTo(page: Page, selector: string) {
  for (let presses = 0; presses < 12; presses++) {
    await page.press('Tab');
    if (await page<boolean>(`${PANEL}?.activeElement?.matches('${selector}') === true`)) return;
  }
  throw new Error(`the Tab key does not reach ${selector}`);
}

async function openList(page: Page) {
  await tabTo(page, '.history');
  await page.press('Enter');
  if (!(await page<boolean>(`${PANEL}.activeElement?.type === 'search'`))) throw new Error('the search field did not get the focus');
}

/** Clicks a button of the list and returns the file that the browser saves. */
async function savedBy(page: Page, label: string, folder: string) {
  await browser.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: folder, eventsEnabled: true });
  const saved = Promise.withResolvers<{ name: string; text: string }>();
  let name = '';
  const onBegin = ({ suggestedFilename }: { suggestedFilename: string }) => { name = suggestedFilename; };
  const onProgress = ({ guid, state }: { guid: string; state: string }) => {
    if (state === 'completed') readFile(join(folder, guid), 'utf8').then((text) => saved.resolve({ name, text }), saved.reject);
  };
  browser.events.on('Browser.downloadWillBegin', onBegin).on('Browser.downloadProgress', onProgress);
  const late = setTimeout(() => saved.reject(new Error(`"${label}" saved no file`)), 10_000);
  try {
    await page(`[...${PANEL}.querySelectorAll('.tools button')].find((button) => button.textContent === '${label}').click()`);
    return await saved.promise;
  } finally {
    clearTimeout(late);
    browser.events.off('Browser.downloadWillBegin', onBegin).off('Browser.downloadProgress', onProgress);
  }
}

const withoutDoubt = (text: string) => text.replace(/ \(\?\)$/, '');

/** The lines of a subtitle file, with their start in seconds. */
const subtitlesIn = (file: string) =>
  file.trim().split('\n\n').map((cue) => {
    const [, times, ...text] = cue.split('\n');
    const [hours, minutes, seconds] = times!.split(' --> ')[0]!.replace(',', '.').split(':').map(Number);
    return { at: hours! * 3600 + minutes! * 60 + seconds!, text: withoutDoubt(text.join(' ')) };
  });

/** What was said can be searched, jumped to, saved, and read again after captions stopped. */
async function checkTranscript() {
  const folder = await mkdtemp(join(tmpdir(), 'earsight-saved-'));
  try {
    await checkTranscriptIn(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** Of the clip that is captioned live: where it is paused, where it goes on at speed 1.5, and where it stops. */
const PAUSE_AT = 14;
const FASTER_FROM = 25;
const LIVE_UNTIL = 38;
/** Where speech without pauses begins in its clip. */
const CUT_SPEECH_AT = 1;

async function checkTranscriptIn(folder: string) {
  const { page, popup } = await startCaptions('/transcript', { language: 'en' });
  const knownLines = async (count: number) =>
    (await linesAhead(popup, count)).map(({ startSeconds, event }) => ({ at: startSeconds!, text: event?.caption?.text ?? '' }));
  let known = await knownLines(5);

  // Read ahead: found with the keyboard, jumped to and saved.
  await shownAfter(page, 0, known[3]!.at + 1);
  known = await knownLines(5);
  await openList(page);
  const ahead = await listedLines(page);
  const word = 'LibriVox';
  const hits = ahead.filter(({ text }) => text.includes(word)).length;
  if (hits < 2) throw new Error(`"${word}" was said ${hits} times, so this proves nothing: ${JSON.stringify(ahead)}`);
  await page.write(word.toLowerCase());
  await page.press('Enter');
  const count = await page<string>(`${PANEL}.querySelector('.count').textContent`);
  if (count !== `2 of ${hits}`) throw new Error(`after Enter, the search says "${count}" and not "2 of ${hits}"`);
  await page.resize({ width: 1280, height: 720 });
  const inBothColors = async (size: string) => {
    for (const [name, color] of [['light', '#ddd'], ['dark', '#111']]) {
      await page(`clip.style.background = document.body.style.background = '${color}'; undefined`);
      await page.screenshot(`transcript-${size}-${name}`);
    }
  };
  await inBothColors('large');
  // Captions go to a player with a picture, which the clip does not have.
  await page(`(async () => {
    const canvas = document.createElement('canvas');
    Object.assign(canvas, { width: 480, height: 270 }).getContext('2d').fillRect(0, 0, 480, 270);
    const picture = (globalThis.picture = document.createElement('video'));
    picture.muted = true;
    picture.srcObject = canvas.captureStream();
    picture.style = 'position: fixed; left: 400px; top: 400px; width: 480px; height: 270px';
    document.body.append(picture);
    await picture.play();
    dispatchEvent(new Event('resize'));
  })()`);
  await inBothColors('small');
  await page(`picture.remove(); clip.style.background = document.body.style.background = ''; undefined`);
  await tabTo(page, 'button.time');
  const wanted = known.find(({ text }) => text === ahead.filter(({ text }) => text.includes(word))[1]!.text)!;
  await page.press('Enter');
  const reached = await page<number>('clip.currentTime');
  if (Math.abs(reached - wanted.at) > 0.5) throw new Error(`the jump went to ${reached} s and not to ${wanted.at} s`);
  const text = await savedBy(page, 'Save text', folder);
  const aheadNow = await listedLines(page);
  const inText = withoutDoubt(text.text.trim()).split('\n').map(withoutDoubt).join('\n');
  const inList = ['Read ahead', '', ...aheadNow.map(({ time, text }) => `${time} ${text}`)].join('\n');
  if (inText !== inList || text.name !== 'Read ahead.txt') throw new Error(`${text.name} is not what the list says: ${text.text}; list: ${inList}`);
  const subtitles = await savedBy(page, 'Save subtitles', folder);
  const isInOrder = subtitlesIn(subtitles.text).every(({ at, text }, i) => text === aheadNow[i]?.text && Math.abs(at - known[i]!.at) < 0.01);
  if (!isInOrder || subtitles.name !== 'Read ahead.srt') throw new Error(`${subtitles.name} is not what the list says: ${subtitles.text}`);
  await page.press('Escape');
  if (await isListOpen(page)) throw new Error('Escape did not close the list');
  if (!(await page<boolean>(`${PANEL}.activeElement?.matches('.history') === true`))) throw new Error('the button did not get the focus back');
  console.log(`TRANSCRIPT OK: read ahead, searched, jumped to ${reached.toFixed(1)} s and saved ${aheadNow.length} lines`);

  await linesAhead(popup, 1, ({ startSeconds }) => startSeconds! > LIVE_UNTIL - 4);
  known = await knownLines(5);
  // The same speech again, live and as another video in the same player.
  await page(`document.title = 'Live'; fetch('/clip-90s.mp3').then((response) => response.blob()).then((file) => {
    clip.src = URL.createObjectURL(file);
    return clip.play();
  })`);
  await shownAt(page, PAUSE_AT);
  await page('new Promise((resolve) => setTimeout(resolve, 1500))');
  // Without a pause, after which a phrase can begin with more silence than the same one read ahead.
  await page(`clip.addEventListener('timeupdate', function change() {
    if (clip.currentTime < ${FASTER_FROM}) return;
    clip.playbackRate = 1.5;
    clip.removeEventListener('timeupdate', change);
  })`);
  await shownAt(page, LIVE_UNTIL);
  const lastLines = () => page('new Promise((resolve) => setTimeout(resolve, 2500))');
  await lastLines();
  await openList(page);
  const mixed = await listedLines(page);
  // A last live line of the video before may have come after the change.
  const earlier = mixed.findIndex(({ title }) => title === 'Live');
  if (mixed[0]!.title !== 'Read ahead' || earlier < 1 || !mixed.every(({ canJump }, i) => canJump === i >= earlier)) throw new Error(`only lines of the present video should have a button: ${JSON.stringify(mixed)}`);
  const live = subtitlesIn((await savedBy(page, 'Save subtitles', folder)).text);
  if (live.length !== mixed.length - earlier) throw new Error(`${live.length} subtitles for ${mixed.length - earlier} lines of the present video`);
  const beginningOf = (text: string) => text.toLowerCase().replace(/[^a-z ]/g, '').split(' ').slice(0, 3).join(' ');
  const offs = known.flatMap(({ at, text }) => {
    const line = live.find((line) => beginningOf(line.text) === beginningOf(text) && Math.abs(line.at - at) < 5);
    return line ? [{ at, off: line.at - at }] : [];
  });
  for (const [from, to] of [[0, PAUSE_AT], [PAUSE_AT, FASTER_FROM], [FASTER_FROM, LIVE_UNTIL]] as const) {
    if (!offs.some(({ at }) => at >= from && at < to)) throw new Error(`no line between ${from} and ${to} s to compare: ${JSON.stringify(live)}`);
  }
  const described = offs.map(({ at, off }) => `${at.toFixed(1)} s: ${off.toFixed(2)}`).join(', ');
  if (offs.some(({ off }) => Math.abs(off) > 0.5)) throw new Error(`live lines are more than 0.5 s off: ${described}`);
  console.log(`TRANSCRIPT OK: live times are off by (in s, with a pause at ${PAUSE_AT} s and speed 1.5 from ${FASTER_FROM} s) ${described}`);
  await page.press('Escape');

  // Speech without pauses is cut after 8 s, at a place that can be seconds before.
  const before = (await popup<EngineEvent[]>('events')).length;
  await page(`(async () => {
    const speech = (await new OfflineAudioContext(1, 48000, 48000).decodeAudioData(await (await fetch('/clip-90s.mp3')).arrayBuffer())).getChannelData(0);
    const samples = Array(${CUT_SPEECH_AT} * 48000).fill(0);
    for (let at = 25.5 * 48000; at < 45 * 48000; at += 960) {
      const piece = speech.subarray(at, at + 960);
      if (piece.some((sample) => Math.abs(sample) > 0.03)) samples.push(...piece);
    }
    document.title = 'Without pauses';
    clip.src = URL.createObjectURL(new Blob([(${WAV_OF})(samples)]));
    clip.playbackRate = 1;
    await clip.play();
  })()`);
  await shownAt(page, CUT_SPEECH_AT + 11);
  await lastLines();
  const captions = (await popup<EngineEvent[]>('events')).slice(before).flatMap(({ caption }) => caption ?? []);
  const [first, second] = captions;
  const isCut = first && second && Math.abs(first.startSeconds + first.durationSeconds - second.startSeconds) < 0.1;
  if (!isCut || first.durationSeconds > 7.2) throw new Error(`no phrase was cut long before it was detected, so this proves nothing: ${JSON.stringify(captions)}`);
  await openList(page);
  const [cut] = subtitlesIn((await savedBy(page, 'Save subtitles', folder)).text);
  const cutOff = cut!.at - CUT_SPEECH_AT;
  if (Math.abs(cutOff) > 0.5) throw new Error(`a cut phrase is ${cutOff.toFixed(2)} s off: ${cut!.text}`);
  console.log(`TRANSCRIPT OK: a phrase cut after ${first.durationSeconds.toFixed(1)} s is off by ${cutOff.toFixed(2)} s`);
  await page.press('Escape');

  // A player in a frame shows its own captions, and the page lists them.
  const inFrame = await page<string>(`new Promise((resolve) => {
    const frame = document.createElement('iframe');
    frame.src = '/ahead-mp4';
    frame.onload = () => resolve((globalThis.framed = frame.contentWindow.clip).src);
    document.body.append(frame);
  })`);
  const [line] = await linesAhead(popup, 1, isOf(inFrame));
  await page(`new Promise((resolve) => {
    framed.ontimeupdate = () => { if (framed.currentTime > ${line!.startSeconds! + 1}) resolve(framed.pause()); };
    framed.play();
  })`);
  const listed = await listedLines(page);
  if (!listed.some(({ canJump }) => canJump)) throw new Error('the video of the page lost its buttons');
  const framed = listed.find(({ title }) => title === 'ahead mp4');
  if (!framed || framed.time !== '0:00' || framed.canJump || !(await hasLine(popup, line!, framed.text))) throw new Error(`the line of the player in the frame is not in the list: ${JSON.stringify(listed)}`);
  const hasButton = await page<boolean>(`${PANEL.replace('document.', `document.querySelector('iframe').contentDocument.`)}.querySelector('.history').checkVisibility()`);
  if (hasButton) throw new Error('the frame has a button for a list of its own');
  console.log(`TRANSCRIPT OK: the page lists the line of a player in a frame: ${framed.text}`);

  // After a stop, the popup opens the list again.
  await stopCaptions(popup);
  const isGone = async () => !(await page<boolean>(`document.querySelector('div[popover]') !== null`));
  const becomes = async (condition: () => Promise<boolean>, problem: string) => {
    const deadline = Date.now() + 5_000;
    while (!(await condition())) if (Date.now() > deadline) throw new Error(problem);
  };
  await becomes(isGone, 'the overlay stayed after captions stopped');
  // The popup has no tab of its own in the browser. Here it has, and must take the captioned one for the active tab.
  const overPage = `{
    const { query } = chrome.tabs;
    chrome.tabs.query = async (filter) => {
      const tabs = await query.call(chrome.tabs, filter.active ? {} : filter);
      return filter.active ? tabs.filter(({ url }) => url === '${SITE}/transcript') : tabs;
    };
  }`;
  const readFromPopup = async () => {
    const opened = await openPage(`chrome-extension://${id}/popup.html`, overPage);
    await becomes(() => opened<boolean>(`document.getElementById('read').checkVisibility()`), 'the popup does not offer to read what was said');
    await opened.screenshot('popup-read');
    await opened(`document.getElementById('read').click()`);
    await becomes(() => isListOpen(page), 'the popup did not open the list');
    const { length } = await listedLines(page);
    if (length < listed.length) throw new Error(`${length} of ${listed.length} lines are left after captions stopped`);
  };
  await readFromPopup();
  await page.screenshot('transcript-stopped');
  await page.press('Escape');
  await becomes(isGone, 'the closed list left something on the page');
  await readFromPopup();
  await page('document.querySelector("iframe").remove()');
  const { popup: next } = await startCaptions('/transcript', { language: 'en' }, page);
  if (!(await isListOpen(page))) throw new Error('a new start closed the list');
  await page('clip.currentTime = 0; clip.play()');
  await becomes(async () => (await page<string>(ON_SCREEN)) !== '', 'no captions came beside the open list');
  await page('clip.pause()');
  await stopCaptions(next);
  await becomes(async () => (await page<string>(ON_SCREEN)) === '', 'captions stayed after a stop beside the open list');
  if (!(await isListOpen(page))) throw new Error('a stop closed the list that was being read');
  console.log(`TRANSCRIPT OK: ${listed.length} lines were read again from the popup after a stop, and beside a new start`);
  await page.press('Escape');
}

/** As the popup and the shortcut do: a start while captions run would drop the new tab's first events. */
function stopCaptions(popup: Page) {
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

  await restartBrowser();
  const opened = await openPage(`${SITE}/ahead-open`);
  await opened(`playTrack('audio/mpeg', '/clip.mp3', 2)`);
  const requestsBefore = modelRequests;
  const restartedAt = Date.now();
  const { popup: restarted } = await startCaptions();
  if (modelRequests !== requestsBefore) throw new Error('the model was downloaded again after a restart');
  console.log(`E2E OK: ready ${Date.now() - restartedAt} ms after a browser restart, nothing downloaded`);
  await stopCaptions(restarted);
  await checkOpenPage(opened);
  await checkAhead('/ahead', { improves: true });
  await checkAhead('/ahead-mp4');
  await checkAhead('/ahead-mp3');
  await checkAhead('/ahead-frame', { inFrame: true });
  await checkAhead('/ahead-file');
  await checkImproved();
  await checkNextTrack();
  await checkTwoFrames();
  await checkFrameLanguage();
  await checkNewFrameLanguage();
  await checkUnmutedLanguage();
  await checkLongFile();
  await checkDelayOff();
  await checkHeadStart();
  await checkEnd();
  await checkPicture();
  await checkLeaving('paused');
  await checkLeaving('playing');
  await checkCrash();
  await checkFailedStop();
  await checkCrashBesideStart();
  await checkAheadCrash();
  await checkLostGpu();
  // A browser whose graphics process crashed three times no longer uses the graphics card.
  await restartBrowser();
  await checkSilent();
  await checkPause();
  await checkLongCaption();
  await checkCrashReason();
  await checkMuted();
  await checkThinBuffer();
  await checkBesidePaused();
  await checkOwnTracks();
  await checkTranscript();
} finally {
  await browser.quit();
  await browser.deleteProfile();
  server.close();
}
