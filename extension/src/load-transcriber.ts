import type { LoadedModels } from './caption-models.ts';
import { CohereWebGpu } from './cohere-webgpu.ts';
import type { ModelFiles } from './model-cache.ts';
import type { ModelName } from './models.ts';
import { WhisperWebGpu } from './whisper-webgpu.ts';

export async function loadInto(loaded: LoadedModels, model: ModelName, files: ModelFiles): Promise<void> {
  if (model === 'cohere') loaded.cohere = await CohereWebGpu.load(files);
  else loaded[model] = await WhisperWebGpu.load(files);
}
