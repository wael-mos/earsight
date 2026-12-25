import * as ort from 'onnxruntime-web/webgpu';
import initDsp from '../../rust-dsp/pkg/dsp_core.js';

const asset = (path: string) => new URL(path, self.location.href).href;

/** Sets up what every caption model needs, or explains why this computer cannot run them. */
export async function prepareGpu(): Promise<void> {
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter || adapter.info.isFallbackAdapter) {
    throw new Error('No usable graphics card was found. Check that hardware acceleration is on in the browser settings.');
  }
  if (!adapter.features.has('shader-f16')) {
    throw new Error('This graphics card or its driver does not support 16-bit shaders, which the caption models need.');
  }
  ort.env.wasm.wasmPaths = asset('ort/');
  ort.env.wasm.numThreads = 1;
  ort.env.webgpu.powerPreference = 'high-performance';
  await initDsp({ module_or_path: asset('dsp_core_bg.wasm') });
}

let watched: GPUDevice | undefined;

/** Calls `lost` when the graphics card is reset, as by its driver or by sleep. Needs a loaded model. */
export async function watchGpu(lost: () => void): Promise<void> {
  const device = await ort.env.webgpu.device;
  if (device === watched) return;
  watched = device;
  // Releasing the last model gives the device up on purpose.
  void device.lost.then(({ reason }) => {
    if (reason !== 'destroyed') lost();
  });
}

export const tokenTensor = (tokens: number[]) =>
  new ort.Tensor('int64', BigInt64Array.from(tokens, BigInt), [1, tokens.length]);
