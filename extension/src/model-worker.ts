import { describeError } from './messages.ts';
import { modelDirectory, storedName, type ModelWorkerEvent } from './model-cache.ts';
import { SOURCES, type ModelFile, type StoredModel } from './models.ts';

declare const MODEL_HOST: string;

const PROGRESS_STEP_BYTES = 4 * 1024 * 1024;

interface SyncAccessHandle {
  getSize(): number;
  truncate(size: number): void;
  write(data: BufferSource, options: { at: number }): number;
  flush(): void;
  close(): void;
}

// Worker-only and Chromium-only methods that TypeScript's DOM library leaves out.
type PartialFile = FileSystemFileHandle & {
  createSyncAccessHandle(): Promise<SyncAccessHandle>;
  move(name: string): Promise<void>;
};

const emit = (event: ModelWorkerEvent) => self.postMessage(event);

async function exists(directory: FileSystemDirectoryHandle, name: string): Promise<boolean> {
  return directory.getFileHandle(name).then(
    () => true,
    (error: unknown) => {
      if (error instanceof DOMException && error.name === 'NotFoundError') return false;
      throw error;
    },
  );
}

async function sha256(file: File): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return new Uint8Array(digest).toHex();
}

/** Appends to the partial file, so an interrupted download continues where it stopped. */
async function download(
  url: string,
  partial: PartialFile,
  file: ModelFile,
  onBytes: (stored: number) => void,
): Promise<void> {
  const access = await partial.createSyncAccessHandle();
  try {
    let stored = access.getSize();
    if (stored >= file.bytes) return;
    const response = await fetch(url, stored > 0 ? { headers: { Range: `bytes=${stored}-` } } : {});
    if (!response.ok || !response.body) throw new Error(`The model server answered ${response.status} for ${file.path}.`);
    if (response.status !== 206) {
      access.truncate(0);
      stored = 0;
    }
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      stored += access.write(chunk as BufferSource, { at: stored });
      onBytes(stored);
    }
    access.flush();
  } finally {
    access.close();
  }
}

async function fetchMissing(model: StoredModel): Promise<void> {
  const { repo, revision, files } = SOURCES[model];
  const directory = await modelDirectory(model);
  const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
  let finishedBytes = 0;
  let reportedBytes = -Infinity;

  for (const file of files) {
    const name = storedName(file.path);
    if (!(await exists(directory, name))) {
      const partial = (await directory.getFileHandle(`${name}.partial`, { create: true })) as PartialFile;
      await download(`${MODEL_HOST}/${repo}/resolve/${revision}/${file.path}`, partial, file, (stored) => {
        const loadedBytes = finishedBytes + stored;
        if (loadedBytes - reportedBytes < PROGRESS_STEP_BYTES) return;
        reportedBytes = loadedBytes;
        emit({ type: 'progress', loadedBytes, totalBytes });
      });
      if ((await sha256(await partial.getFile())) !== file.sha256) {
        await directory.removeEntry(`${name}.partial`);
        throw new Error(`The download of ${file.path} was damaged. Press Start to try again.`);
      }
      await partial.move(name);
    }
    finishedBytes += file.bytes;
  }
}

self.onmessage = ({ data: model }: MessageEvent<StoredModel>) => {
  fetchMissing(model).then(
    () => emit({ type: 'done' }),
    (error: unknown) => emit({ type: 'error', message: describeError(error) }),
  );
};
