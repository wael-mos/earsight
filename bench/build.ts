import { cp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { removeDynamicEvaluation } from '../tools/csp-safe-ort.ts';

const here = import.meta.dir;
const dist = join(here, 'dist');
const ortDist = join(here, 'node_modules/onnxruntime-web/dist');
const ORT_BUILDS = ['ort-wasm-simd-threaded.jsep', 'ort-wasm-simd-threaded.asyncify'];

await rm(dist, { recursive: true, force: true });
await cp(join(here, 'ext'), dist, { recursive: true });
await mkdir(join(dist, 'ort'));
for (const name of ORT_BUILDS) {
  await cp(join(ortDist, `${name}.wasm`), join(dist, 'ort', `${name}.wasm`));
  const glue = await Bun.file(join(ortDist, `${name}.mjs`)).text();
  await Bun.write(join(dist, 'ort', `${name}.mjs`), removeDynamicEvaluation(name, glue));
}
await Bun.build({
  entrypoints: [join(here, 'bench.ts'), join(here, 'bench-webgpu.ts')],
  outdir: dist,
  target: 'browser',
  format: 'esm',
  conditions: ['onnxruntime-web-use-extern-wasm'],
});
