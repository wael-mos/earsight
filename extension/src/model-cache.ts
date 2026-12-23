import { SOURCES, type StoredModel } from './models.ts';

export type ModelWorkerEvent =
  | { type: 'progress'; loadedBytes: number; totalBytes: number }
  | { type: 'done' }
  | { type: 'error'; message: string };

export interface ModelFiles {
  bytes(path: string): Promise<Uint8Array>;
  json<T>(path: string): Promise<T>;
}

export const storedName = (path: string) => path.replaceAll('/', '__');

export async function modelDirectory(model: StoredModel): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  const models = await root.getDirectoryHandle('models', { create: true });
  return models.getDirectoryHandle(`${model}-${SOURCES[model].revision.slice(0, 12)}`, { create: true });
}

/** Makes sure every file of the model is stored and verified, downloading only what is missing. */
export async function fetchModel(
  model: StoredModel,
  onProgress: (loadedBytes: number, totalBytes: number) => void,
  signal: AbortSignal,
): Promise<ModelFiles> {
  signal.throwIfAborted();
  const worker = new Worker('model-worker.js', { type: 'module' });
  try {
    await new Promise<void>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      worker.onerror = (event) => reject(new Error(`Model download failed: ${event.message}`));
      worker.onmessage = ({ data }: MessageEvent<ModelWorkerEvent>) => {
        if (data.type === 'progress') onProgress(data.loadedBytes, data.totalBytes);
        else if (data.type === 'done') resolve();
        else reject(new Error(data.message));
      };
      worker.postMessage(model);
    });
  } finally {
    worker.terminate();
  }

  const directory = await modelDirectory(model);
  const open = async (path: string) => (await directory.getFileHandle(storedName(path))).getFile();
  return {
    bytes: async (path) => new Uint8Array(await (await open(path)).arrayBuffer()),
    json: async <T>(path: string) => JSON.parse(await (await open(path)).text()) as T,
  };
}
