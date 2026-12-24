import { cp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { removeDynamicEvaluation } from '../tools/csp-safe-ort.ts';

const here = import.meta.dir;
// The end-to-end test serves models locally, builds into its own folder, and cannot click the toolbar
// button that would grant access to the tab, so it asks for its test site up front. The accuracy run adds a page.
const { MODEL_HOST = 'https://huggingface.co', OUT_DIR = 'dist', TEST_SITE, EXTRA_PAGE } = process.env;
const dist = join(here, OUT_DIR);
const src = (name: string) => join(here, 'src', name);
const ortDist = join(here, 'node_modules/onnxruntime-web/dist');

await rm(dist, { recursive: true, force: true });
await cp(join(here, 'public'), dist, { recursive: true });
await cp(join(here, '../LICENSE'), join(dist, 'LICENSE'));
if (TEST_SITE) {
  const manifest = Bun.file(join(dist, 'manifest.json'));
  const { content_scripts, ...rest } = await manifest.json();
  for (const script of content_scripts) script.matches = [TEST_SITE];
  await Bun.write(manifest, JSON.stringify({ ...rest, content_scripts, host_permissions: [TEST_SITE] }));
}
if (EXTRA_PAGE) await Bun.write(join(dist, `${EXTRA_PAGE}.html`), `<!doctype html><title>${EXTRA_PAGE}</title>`);
await cp(join(here, '../rust-dsp/pkg/dsp_core_bg.wasm'), join(dist, 'dsp_core_bg.wasm'));

for (const name of ['ort-wasm-simd-threaded', 'ort-wasm-simd-threaded.asyncify']) {
  await cp(join(ortDist, `${name}.wasm`), join(dist, 'ort', `${name}.wasm`));
  const glue = await Bun.file(join(ortDist, `${name}.mjs`)).text();
  const safe = glue.includes('new Function') ? removeDynamicEvaluation(name, glue) : glue;
  await Bun.write(join(dist, 'ort', `${name}.mjs`), safe);
}

await Bun.build({
  entrypoints: [
    src('background.ts'),
    src('offscreen.ts'),
    src('speech-worker.ts'),
    src('model-worker.ts'),
    src('voice-worker.ts'),
    src('separation-worker.ts'),
    src('capture-worklet.ts'),
    src('popup.ts'),
    ...(EXTRA_PAGE ? [src(`${EXTRA_PAGE}.ts`)] : []),
  ],
  root: join(here, 'src'),
  outdir: dist,
  target: 'browser',
  format: 'esm',
  define: { MODEL_HOST: JSON.stringify(MODEL_HOST) },
  conditions: ['onnxruntime-web-use-extern-wasm'],
});

// Injected scripts cannot be ES modules.
const injected = [src('content.ts'), src('ahead-reader.ts'), src('frame-starter.ts')];
await Bun.build({ entrypoints: injected, outdir: dist, target: 'browser', format: 'iife' });
