// Makes dist-release/earsight-<version>.zip for a GitHub release, and refuses it when a file in it names this computer or
// its user, or looks like it holds a secret. The Rust part is always built again. Runs on Windows only.
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { homedir, hostname, userInfo } from 'node:os';
import { join } from 'node:path';

const here = import.meta.dir;
const release = join(here, 'dist-release');
// Windows' own tar writes zips. The one of Git, which can come first, does not.
const tar = join(process.env['SystemRoot'] ?? 'C:/Windows', 'System32/tar.exe');
const { version } = await Bun.file(join(here, 'public/manifest.json')).json();
const zip = join(release, `earsight-${version}.zip`);

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const FORBIDDEN: Record<string, RegExp> = {
  'the name of this computer or its user': new RegExp([userInfo().username, hostname()].map(escaped).join('|'), 'i'),
  'a path in a user folder': /[a-z]:[\\/]+users[\\/]/i,
  'something like a secret':
    /AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{30}|github_pat_\w{30}|sk-[A-Za-z0-9_-]{32}|hf_[A-Za-z0-9]{30}|npm_[A-Za-z0-9]{30}|AIza[\w-]{35}|BEGIN [A-Z ]*PRIVATE KEY/,
};

await rm(release, { recursive: true, force: true });
await mkdir(release, { recursive: true });

// Rust writes the paths of its sources into the WebAssembly file, and those of libraries lie in the user's folder.
const env = { ...process.env, CARGO_ENCODED_RUSTFLAGS: `--remap-path-prefix=${homedir()}=~` };
await Bun.$`bun run build:dsp`.cwd(here).env(env);
await Bun.$`bun build.ts`.cwd(here).env({ ...process.env, OUT_DIR: 'dist-release/earsight' });
await Bun.$`${tar} -a -c -f ${zip} -C ${release} earsight`;

// The zip itself is searched, not the folder it was made from.
const unpacked = join(release, 'unpacked');
await mkdir(unpacked);
await Bun.$`${tar} -x -f ${zip} -C ${unpacked}`;
const problems: string[] = [];
let files = 0;
for (const name of await readdir(unpacked, { recursive: true })) {
  const path = join(unpacked, name);
  if (!(await stat(path)).isFile()) continue;
  files++;
  const text = Buffer.from(await Bun.file(path).arrayBuffer()).toString('latin1');
  // Without its zero bytes, text in UTF-16 is found too.
  const searched = [name, text, text.replaceAll('\0', '')];
  for (const [what, pattern] of Object.entries(FORBIDDEN)) {
    if (searched.some((part) => pattern.test(part))) problems.push(`${name}: ${what}`);
  }
}
await rm(unpacked, { recursive: true });

if (files === 0) problems.push('the zip is empty');
if (problems.length > 0) {
  await rm(zip);
  throw new Error(`This release must not be published:\n${problems.join('\n')}`);
}
console.log(`${zip}: ${files} files, nothing personal or secret found`);
