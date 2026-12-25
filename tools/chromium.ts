// Runs on Node: loading an unpacked extension needs Chromium's --remote-debugging-pipe (fds 3 and 4).
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';

const EXECUTABLES: Record<string, string> = {
  chrome: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  edge: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  helium: join(process.env['LOCALAPPDATA'] ?? '', 'imput/Helium/Application/chrome.exe'),
};

export type Send = <T = unknown>(method: string, params?: object, sessionId?: string) => Promise<T>;

export function unpackedExtensionId(path: string): string {
  const digest = createHash('sha256').update(Buffer.from(path, 'utf16le')).digest('hex').slice(0, 32);
  return [...digest].map((digit) => String.fromCharCode(97 + parseInt(digit, 16))).join('');
}

function openPipe(write: Writable, read: Readable, events: EventEmitter): Send {
  let nextId = 0;
  let buffered = '';
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  read.setEncoding('utf8').on('data', (chunk: string) => {
    const messages = (buffered + chunk).split('\0');
    buffered = messages.pop() ?? '';
    for (const text of messages) {
      const message = JSON.parse(text) as {
        id?: number;
        result?: unknown;
        error?: { message: string };
        method?: string;
        params?: unknown;
      };
      if (message.method) events.emit(message.method, message.params);
      const call = message.id === undefined ? undefined : pending.get(message.id);
      if (!call) continue;
      pending.delete(message.id!);
      if (message.error) call.reject(new Error(message.error.message));
      else call.resolve(message.result);
    }
  });
  return <T>(method: string, params: object = {}, sessionId?: string) =>
    new Promise<T>((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      write.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
}

/**
 * Starts a browser on a new throwaway profile, or on one kept from an earlier launch. It has no window, so it never
 * takes focus from someone using the computer, and it is muted unless a test needs the tab's sound: muting it also
 * silences what tab capture hears. Then mute the browser's audio session in the operating system, so that nobody hears it.
 */
export async function launchChromium(
  browser: string,
  flags: (profile: string) => string[],
  existingProfile?: string,
  { sound = false }: { sound?: boolean } = {},
) {
  const executable = EXECUTABLES[browser];
  if (!executable || !existsSync(executable)) throw new Error(`browser not found: ${browser}`);
  const profile = existingProfile ?? (await mkdtemp(join(tmpdir(), 'webnn-bench-')));
  const child = spawn(
    executable,
    [
      `--user-data-dir=${profile}`,
      '--remote-debugging-pipe',
      '--enable-unsafe-extension-debugging',
      '--no-first-run',
      '--no-default-browser-check',
      '--headless=new',
      ...(sound ? [] : ['--mute-audio']),
      ...flags(profile),
      '--no-startup-window',
    ],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
  );
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const events = new EventEmitter();
  const send = openPipe(child.stdio[3] as Writable, child.stdio[4] as Readable, events);
  return {
    profile,
    send,
    /** What the browser reports by itself, by method, such as `Target.attachedToTarget`. */
    events,
    exited,
    /** Opens a page in a window of its own. */
    async openWindow(url: string): Promise<string> {
      const options = { url, newWindow: true, background: true, focus: false };
      return (await send<{ targetId: string }>('Target.createTarget', options)).targetId;
    },
    async quit(): Promise<void> {
      if (child.exitCode === null) await Promise.race([send('Browser.close').catch(() => undefined), exited]);
      await exited;
    },
    deleteProfile: () => rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }),
  };
}
