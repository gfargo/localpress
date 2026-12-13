/**
 * End-to-end check of the published engine package on plain Node.
 *
 *   1. `npm pack` packages/engine (its prepack runs `bun run build:engine`).
 *   2. Check the tarball holds only dist/, README, LICENSE and package.json.
 *   3. Make a throwaway Node project, `npm install` the tarball + sharp (the
 *      same version the CLI uses) + @jsquash/webp, and convert a PNG, a JPEG
 *      and an animated GIF to WebP with `node` (no Bun on that side).
 *   4. Run the in-repo engine (src/engine/image) on the same inputs with the
 *      same options under Bun, and require byte-identical output, with the
 *      GIF still animated, for the sharp and jSquash encoders alike. Also
 *      run optimizeLocalFiles over a small folder on Node, with and without
 *      `gifToVideo` (animated GIF → MP4 + poster through the system ffmpeg;
 *      skipped with a note when ffmpeg isn't installed, unless
 *      LOCALPRESS_REQUIRE_FFMPEG=1).
 *   5. Type-check a consumer file against the packed .d.ts.
 *
 * Usage: bun run test:engine-node
 *
 * Env:
 *   ENGINE_NODE_BIN    node binary to use (default: `node` on PATH)
 *   ENGINE_NODE_MAJOR  required Node major version (default: 22; "any" to skip)
 *   ENGINE_SHARP       sharp version to install (default: the repo's installed sharp)
 *   ENGINE_KEEP_TMP=1  keep the throwaway project for inspection
 *   LOCALPRESS_REQUIRE_FFMPEG=1  fail instead of skipping the video checks
 *                      when ffmpeg is missing
 */

import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { optimizeImage } from '../src/engine/image/optimize.ts';
import type { OptimizeOptions } from '../src/engine/image/types.ts';
import { isFfmpegAvailable } from '../src/engine/image/video.ts';

const root = resolve(import.meta.dir, '..');
const pkgDir = join(root, 'packages', 'engine');

const FIXTURES: { file: string; mime: string; opts: OptimizeOptions; animated?: boolean }[] = [
  {
    file: 'assets/ui-browser-list.png',
    mime: 'image/png',
    opts: { toFormat: 'webp', quality: 85 },
  },
  {
    file: 'test/tarball/fixtures/test.jpg',
    mime: 'image/jpeg',
    opts: { toFormat: 'webp', quality: 85 },
  },
  {
    file: 'assets/demo-full-workflow.gif',
    mime: 'image/gif',
    opts: { toFormat: 'webp', quality: 85 },
    animated: true,
  },
  // Optional jSquash encoder path (needs the @jsquash/webp peer).
  {
    file: 'assets/ui-browser-list.png',
    mime: 'image/png',
    opts: { toFormat: 'webp', quality: 85, encoder: 'jsquash' },
  },
];

const failures: string[] = [];
function check(ok: boolean, message: string): void {
  console.log(`${ok ? '  ✓' : '  ✗'} ${message}`);
  if (!ok) failures.push(message);
}

function run(cmd: string[], cwd: string, env: Record<string, string | undefined> = {}): string {
  const proc = Bun.spawnSync(cmd, {
    cwd,
    env: { ...process.env, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (proc.exitCode !== 0) {
    console.error(proc.stdout.toString());
    console.error(proc.stderr.toString());
    throw new Error(`command failed (${proc.exitCode}): ${cmd.join(' ')}`);
  }
  return proc.stdout.toString();
}

const sha256 = (buf: Uint8Array) => createHash('sha256').update(buf).digest('hex');
const repoVersion = (name: string) =>
  JSON.parse(readFileSync(join(root, 'node_modules', name, 'package.json'), 'utf8')).version;

const nodeBin = process.env.ENGINE_NODE_BIN ?? Bun.which('node');
if (!nodeBin) throw new Error('node not found on PATH (set ENGINE_NODE_BIN)');
const nodeDir = dirname(nodeBin);
const npmBin = join(nodeDir, process.platform === 'win32' ? 'npm.cmd' : 'npm');
const pathWithNode = `${nodeDir}:${process.env.PATH ?? ''}`;

const nodeVersion = run([nodeBin, '--version'], root).trim();
const wantMajor = process.env.ENGINE_NODE_MAJOR ?? '22';
console.log(`Node ${nodeVersion} (${nodeBin})`);
if (wantMajor !== 'any' && !nodeVersion.startsWith(`v${wantMajor}.`)) {
  throw new Error(`expected Node ${wantMajor}.x, got ${nodeVersion} (set ENGINE_NODE_BIN)`);
}

const work = mkdtempSync(join(tmpdir(), 'localpress-engine-node-'));
try {
  // -- 1/2. Pack and inspect the tarball --------------------------------------
  console.log('\nPacking packages/engine');
  const packJson = run([npmBin, 'pack', '--json', '--pack-destination', work], pkgDir, {
    PATH: pathWithNode,
  });
  const [packed] = JSON.parse(packJson.slice(packJson.indexOf('[')));
  const tarball = join(work, packed.filename);
  const files: string[] = packed.files.map((f: { path: string }) => f.path);
  console.log(`  ${packed.filename}: ${files.length} files, ${packed.size} bytes`);
  check(files.includes('dist/index.js'), 'tarball has dist/index.js');
  check(files.includes('dist/index.d.ts'), 'tarball has dist/index.d.ts');
  const stray = files.filter(
    (f) => !(f.startsWith('dist/') || ['package.json', 'README.md', 'LICENSE'].includes(f)),
  );
  check(stray.length === 0, `tarball holds only dist/, README, LICENSE (extra: ${stray})`);
  check(
    files.every((f) => !/\.ts$/.test(f) || f.endsWith('.d.ts')),
    'tarball has no TypeScript sources',
  );

  // -- 3. Throwaway Node project -----------------------------------------------
  const app = join(work, 'app');
  mkdirSync(app, { recursive: true });
  writeFileSync(
    join(app, 'package.json'),
    JSON.stringify({ name: 'engine-node-smoke', private: true, type: 'module' }, null, 2),
  );
  const sharpVersion = process.env.ENGINE_SHARP ?? repoVersion('sharp');
  const webpVersion = repoVersion('@jsquash/webp');
  console.log(`\nInstalling tarball + sharp@${sharpVersion} + @jsquash/webp@${webpVersion}`);
  run(
    [
      npmBin,
      'install',
      '--no-audit',
      '--no-fund',
      '--loglevel=error',
      tarball,
      `sharp@${sharpVersion}`,
      `@jsquash/webp@${webpVersion}`,
    ],
    app,
    { PATH: pathWithNode },
  );

  const inputs = FIXTURES.map((f, i) => {
    const dest = join(app, `in-${i}-${basename(f.file)}`);
    copyFileSync(join(root, f.file), dest);
    return { path: dest, mime: f.mime, opts: f.opts };
  });

  writeFileSync(
    join(app, 'run.mjs'),
    `import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { optimizeImage, optimizeLocalFiles, mimeToFormat, AnimatedImageError, UnsupportedFormatError, SharpNotInstalledError, FfmpegUnavailableError, isFfmpegAvailable, readGifInfo } from '@gfargo/localpress-engine';

if (typeof globalThis.Bun !== 'undefined') throw new Error('running under Bun, expected Node');
for (const [name, value] of Object.entries({ AnimatedImageError, UnsupportedFormatError, SharpNotInstalledError, FfmpegUnavailableError })) {
  if (typeof value !== 'function') throw new Error(name + ' is not exported');
}
if (mimeToFormat('image/png') !== 'png') throw new Error('mimeToFormat broken');

const inputs = JSON.parse(process.argv[2]);
const out = [];
for (const input of inputs) {
  const started = Date.now();
  const result = await optimizeImage(readFileSync(input.path), input.mime, input.opts);
  const sha256 = createHash('sha256').update(result.bytes).digest('hex');
  let stable = true;
  if (input.opts.encoder === 'jsquash') {
    for (let i = 0; i < 3; i++) {
      const again = await optimizeImage(readFileSync(input.path), input.mime, input.opts);
      stable &&= createHash('sha256').update(again.bytes).digest('hex') === sha256;
    }
  }
  const meta = await sharp(result.bytes).metadata();
  out.push({
    sha256,
    stable,
    before: result.before.sizeBytes,
    after: result.after.sizeBytes,
    format: meta.format,
    pages: meta.pages ?? 1,
    steps: result.appliedSteps,
    ms: Date.now() - started,
  });
}

let animatedErr = null;
try {
  await optimizeImage(readFileSync(inputs[2].path), 'image/gif', { toFormat: 'jpeg' });
} catch (err) {
  animatedErr = err instanceof AnimatedImageError;
}
let unsupportedErr = null;
try {
  await optimizeImage(readFileSync(inputs[0].path), 'image/png', { toFormat: 'svg' });
} catch (err) {
  unsupportedErr = err instanceof UnsupportedFormatError;
}
// Folder runner: the inputs' directory, mirrored into ./batch-out.
const { mkdirSync, copyFileSync } = await import('node:fs');
mkdirSync('batch-in/nested', { recursive: true });
copyFileSync(inputs[0].path, 'batch-in/nested/shot.png');
copyFileSync(inputs[2].path, 'batch-in/loop.gif');
const first = await optimizeLocalFiles({ inputs: ['batch-in'], out: 'batch-out', optimize: { toFormat: 'webp', quality: 85 } });
const second = await optimizeLocalFiles({ inputs: ['batch-in'], out: 'batch-out', optimize: { toFormat: 'webp', quality: 85 } });
const batch = {
  written: first.totals.written,
  outputs: first.results.map((r) => r.output.slice(r.output.indexOf('batch-out'))).sort(),
  secondSkips: second.results.map((r) => r.skipReason),
};

// Animated GIF → MP4 + poster (system ffmpeg), when the caller says it's there.
const rel = (p, dir) => (p ? p.slice(p.indexOf(dir)) : p);
let video = null;
if (process.argv[3] === '1') {
  const report = await optimizeLocalFiles({ inputs: ['batch-in'], out: 'video-out', optimize: { toFormat: 'webp', quality: 85 }, gifToVideo: {} });
  const r = report.results.find((x) => x.relativePath === 'loop.gif');
  const png = report.results.find((x) => x.relativePath !== 'loop.gif');
  const bytes = readFileSync(r.output);
  video = {
    available: await isFfmpegAvailable(),
    status: r.status,
    format: r.format,
    output: rel(r.output, 'video-out'),
    poster: rel(r.video?.poster, 'video-out'),
    posterFormat: r.video?.poster ? (await sharp(readFileSync(r.video.poster)).metadata()).format : null,
    width: r.video?.width,
    height: r.video?.height,
    gifWidth: readGifInfo(readFileSync('batch-in/loop.gif')).width,
    mimeType: r.video?.mimeType,
    ftyp: bytes.subarray(4, 8).toString('latin1'),
    bytesBefore: r.bytesBefore,
    bytesAfter: r.bytesAfter,
    stillOutput: rel(png.output, 'video-out'),
  };
}
const missing = await optimizeLocalFiles({ inputs: ['batch-in/loop.gif'], out: 'missing-out', optimize: { toFormat: 'webp' }, gifToVideo: { ffmpegPath: '/nonexistent/ffmpeg' } });
const noFfmpeg = { skipReason: missing.results[0].skipReason, failed: missing.totals.failed };
console.log(JSON.stringify({ node: process.version, out, animatedErr, unsupportedErr, batch, video, noFfmpeg }));
`,
  );

  const hasFfmpeg = await isFfmpegAvailable('mp4');
  if (!hasFfmpeg && process.env.LOCALPRESS_REQUIRE_FFMPEG === '1') {
    throw new Error('ffmpeg with libx264 not found, and LOCALPRESS_REQUIRE_FFMPEG=1');
  }
  console.log('\nConverting with node');
  const nodeResult = JSON.parse(
    run([nodeBin, 'run.mjs', JSON.stringify(inputs), hasFfmpeg ? '1' : '0'], app, {
      PATH: pathWithNode,
    })
      .trim()
      .split('\n')
      .pop() as string,
  );
  check(nodeResult.node === nodeVersion, `ran on ${nodeResult.node}`);
  check(nodeResult.animatedErr === true, 'animated GIF → JPEG throws AnimatedImageError');
  check(nodeResult.unsupportedErr === true, 'SVG target throws UnsupportedFormatError');
  check(
    nodeResult.batch.written === 2 &&
      JSON.stringify(nodeResult.batch.outputs) ===
        JSON.stringify(['batch-out/loop.gif.webp', 'batch-out/nested/shot.png.webp']),
    `optimizeLocalFiles mirrors a folder (${JSON.stringify(nodeResult.batch.outputs)})`,
  );
  check(
    nodeResult.batch.secondSkips.every((r: string) => r === 'up-to-date'),
    'optimizeLocalFiles skips up-to-date outputs on a second run',
  );
  check(
    nodeResult.noFfmpeg.skipReason === 'ffmpeg-unavailable' && nodeResult.noFfmpeg.failed === 0,
    `gifToVideo without ffmpeg skips the GIF (${JSON.stringify(nodeResult.noFfmpeg)})`,
  );
  if (nodeResult.video) {
    const v = nodeResult.video;
    console.log(
      `  gifToVideo: loop.gif ${v.bytesBefore} → ${v.bytesAfter} bytes MP4, ${v.width}×${v.height}`,
    );
    check(v.available === true, 'isFfmpegAvailable() is true on Node');
    check(
      v.status === 'written' &&
        v.format === 'mp4' &&
        v.output === 'video-out/loop.gif.mp4' &&
        v.ftyp === 'ftyp' &&
        v.mimeType === 'video/mp4',
      `gifToVideo writes loop.gif.mp4 (${JSON.stringify(v)})`,
    );
    check(
      v.poster === 'video-out/loop.gif.poster.webp' && v.posterFormat === 'webp',
      'gifToVideo writes a WebP poster',
    );
    check(v.width === v.gifWidth + (v.gifWidth % 2) && v.height > 0, 'video size is reported');
    check(v.bytesAfter < v.bytesBefore, 'MP4 is smaller than the GIF');
    check(
      v.stillOutput === 'video-out/nested/shot.png.webp',
      'stills still go to WebP alongside gifToVideo',
    );
  } else {
    console.log('  (ffmpeg not installed: skipped the gifToVideo checks)');
  }

  // -- 4. Compare with the in-repo engine ----------------------------------------
  console.log('\nComparing with the in-repo engine (Bun)');
  const sharpLib = (await import('sharp')).default;
  for (const [i, fixture] of FIXTURES.entries()) {
    const nodeOut = nodeResult.out[i];
    const local = await optimizeImage(
      readFileSync(join(root, fixture.file)),
      fixture.mime,
      fixture.opts,
    );
    const localPages = (await sharpLib(local.bytes).metadata()).pages ?? 1;
    const label = `${fixture.file} → webp${fixture.opts.encoder === 'jsquash' ? ' (jsquash)' : ''}`;
    console.log(
      `  ${label}: ${nodeOut.before} → ${nodeOut.after} bytes, ${nodeOut.pages} page(s), ${nodeOut.ms} ms`,
    );
    check(nodeOut.format === 'webp', `${label}: output is WebP`);
    const isJsquash = fixture.opts.encoder === 'jsquash';
    if (isJsquash) {
      check(nodeOut.stable, `${label}: same bytes on repeated encodes in Node`);
    }
    // Holds for jSquash too: under Bun on x64 the engine uses @jsquash/webp's
    // scalar build, whose bytes match V8's (see selectWebpBuild in jsquash.ts).
    check(nodeOut.sha256 === sha256(local.bytes), `${label}: bytes match the in-repo engine`);
    if (fixture.animated) {
      check(nodeOut.pages > 1 && nodeOut.pages === localPages, `${label}: still animated`);
    }
  }

  // -- 5. Types --------------------------------------------------------------
  console.log('\nType-checking a consumer against the packed .d.ts');
  writeFileSync(
    join(app, 'check.ts'),
    `import { optimizeImage, AnimatedImageError, type OptimizeOptions, type OptimizeResult, type LocalFileResult, type LocalVideoInfo } from '@gfargo/localpress-engine';
const opts: OptimizeOptions = { toFormat: 'webp', quality: 85 };
const result: OptimizeResult = await optimizeImage(Buffer.from([]), 'image/png', opts);
const n: number = result.after.sizeBytes;
const e: Error = new AnimatedImageError('gif', 'jpeg');
const v: LocalVideoInfo | undefined = ({} as LocalFileResult).video;
const w: number | undefined = v?.width;
// Fails (unused directive) if the .d.ts imports don't resolve and everything is \`any\`.
// @ts-expect-error sizeBytes is a number
const s: string = result.after.sizeBytes;
export { n, e, s, w };
`,
  );
  run(
    [
      join(root, 'node_modules', '.bin', 'tsc'),
      '--noEmit',
      '--strict',
      '--skipLibCheck',
      '--target',
      'es2022',
      '--module',
      'nodenext',
      '--moduleResolution',
      'nodenext',
      '--typeRoots',
      join(root, 'node_modules'),
      '--types',
      'bun-types',
      'check.ts',
    ],
    app,
  );
  check(true, 'consumer type-checks against dist/*.d.ts');
} finally {
  if (process.env.ENGINE_KEEP_TMP === '1') console.log(`\nKept ${work}`);
  else rmSync(work, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log('\nengine on Node: all checks passed');
