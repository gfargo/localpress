/**
 * Build the standalone engine package (packages/engine → @gfargo/localpress-engine).
 *
 * Compiles src/engine/image/index.ts and everything it imports to plain ESM
 * + .d.ts with tsc. `rewriteRelativeImportExtensions` turns the source's
 * `./x.ts` imports into `./x.js`, so the output runs on Node without Bun or
 * type stripping. The CLI build (scripts/build-tarball.ts) is untouched.
 *
 * Usage: bun run build:engine
 */

import {
  copyFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const pkgDir = join(root, 'packages', 'engine');
const distDir = join(pkgDir, 'dist');

rmSync(distDir, { recursive: true, force: true });

const tsc = Bun.spawnSync(
  [join(root, 'node_modules', '.bin', 'tsc'), '-p', join(pkgDir, 'tsconfig.json')],
  { stdout: 'inherit', stderr: 'inherit' },
);
if (tsc.exitCode !== 0) {
  console.error('engine build: tsc failed');
  process.exit(tsc.exitCode ?? 1);
}

// Guard: the entry must compile only engine files. tsc would happily follow
// an import into src/cli and emit it, so check the output tree explicitly.
const allowed = new Set([
  'gif',
  'index',
  'jsquash',
  'local-batch',
  'mime',
  'optimize',
  'sharp-loader',
  'types',
  'video',
]);
const emitted = readdirSync(distDir);
for (const file of emitted) {
  const base = file.replace(/\.d\.ts$|\.js$/, '');
  if (!allowed.has(base)) {
    console.error(`engine build: unexpected file in dist: ${file}`);
    process.exit(1);
  }
}
if (!existsSync(join(distDir, 'index.js')) || !existsSync(join(distDir, 'index.d.ts'))) {
  console.error('engine build: dist/index.js or dist/index.d.ts is missing');
  process.exit(1);
}

// tsc rewrites `./x.ts` → `./x.js` in emitted JS but leaves declaration files
// pointing at `.ts`, which a consumer's TypeScript won't resolve. Fix those.
for (const file of emitted.filter((f) => f.endsWith('.d.ts'))) {
  const path = join(distDir, file);
  const src = readFileSync(path, 'utf8');
  writeFileSync(path, src.replace(/(from\s+['"]\.{1,2}\/[^'"]+)\.ts(['"])/g, '$1.js$2'));
}

copyFileSync(join(root, 'LICENSE'), join(pkgDir, 'LICENSE'));

console.log(`engine build: ${emitted.length} files → ${distDir}`);
