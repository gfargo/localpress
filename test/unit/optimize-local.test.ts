/**
 * Local-files mode for `optimize` (`--input <paths...> --out <dir>`), issue #343.
 *
 * The engine-level tests call `optimizeLocalFiles` directly; the CLI tests run
 * `src/cli/index.ts` with an empty XDG_CONFIG_HOME, so there is no site
 * configured — local mode must work anyway and must not create any config.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as childProcess from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LOCAL_MANIFEST_FILENAME,
  LocalBatchUsageError,
  localOutputRelativePath,
  optimizeLocalFiles,
} from '../../src/engine/image/local-batch.ts';

const CLI_ENTRY = join(process.cwd(), 'src', 'cli', 'index.ts');
const ANIMATED_GIF = join(import.meta.dir, '..', 'fixtures', 'local-files', 'animated.gif');

async function sharpLib() {
  return (await import('sharp')).default;
}

/** A 160×120 gradient with light noise: big as PNG, much smaller as WebP. */
async function makeRaw(): Promise<{ data: Buffer; width: number; height: number }> {
  const width = 160;
  const height = 120;
  const data = Buffer.alloc(width * height * 3);
  let seed = 42;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const i = (y * width + x) * 3;
      data[i] = (x * 255) / width;
      data[i + 1] = (y * 255) / height;
      data[i + 2] = 128 + (seed % 32);
    }
  }
  return { data, width, height };
}

async function makePng(): Promise<Buffer> {
  const sharp = await sharpLib();
  const { data, width, height } = await makeRaw();
  return sharp(data, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
}

async function makeJpeg(): Promise<Buffer> {
  const sharp = await sharpLib();
  const { data, width, height } = await makeRaw();
  return sharp(data, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 95 })
    .toBuffer();
}

/** A heavily compressed WebP: re-encoding it at q=100 can only grow. */
async function makeTinyWebp(): Promise<Buffer> {
  const sharp = await sharpLib();
  const { data, width, height } = await makeRaw();
  return sharp(data, { raw: { width, height, channels: 3 } })
    .webp({ quality: 1 })
    .toBuffer();
}

const SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="red"/></svg>',
);

let root: string;
let src: string;
let out: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'localpress-local-files-'));
  src = join(root, 'uploads');
  out = join(root, 'cache');
  mkdirSync(join(src, '2024', '05'), { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('localOutputRelativePath', () => {
  test('appends the target extension to the full source name', () => {
    expect(localOutputRelativePath('blog/foo.png', 'png', 'webp')).toBe('blog/foo.png.webp');
    expect(localOutputRelativePath('foo.jpg', 'jpeg', 'avif')).toBe('foo.jpg.avif');
    expect(localOutputRelativePath('foo.gif', 'gif', 'jpeg')).toBe('foo.gif.jpg');
  });

  test('keeps the name when the format does not change', () => {
    expect(localOutputRelativePath('foo.webp', 'webp', 'webp')).toBe('foo.webp');
    expect(localOutputRelativePath('foo.jpeg', 'jpeg', 'jpeg')).toBe('foo.jpeg');
    expect(localOutputRelativePath('foo.png', 'png', undefined)).toBe('foo.png');
  });
});

describe('optimizeLocalFiles', () => {
  test('PNG and JPEG convert to WebP in a mirrored tree', async () => {
    const sharp = await sharpLib();
    writeFileSync(join(src, '2024', '05', 'shot.png'), await makePng());
    writeFileSync(join(src, 'photo.jpg'), await makeJpeg());

    const report = await optimizeLocalFiles({
      inputs: [src],
      out,
      optimize: { toFormat: 'webp', quality: 85 },
    });

    expect(report.totals.written).toBe(2);
    expect(report.totals.failed).toBe(0);
    const png = report.results.find((r) => r.relativePath.endsWith('shot.png'));
    const jpg = report.results.find((r) => r.relativePath === 'photo.jpg');
    expect(png?.output).toBe(join(out, '2024', '05', 'shot.png.webp'));
    expect(jpg?.output).toBe(join(out, 'photo.jpg.webp'));

    for (const r of [png, jpg]) {
      expect(r?.status).toBe('written');
      expect(r?.format).toBe('webp');
      expect(r?.bytesAfter).toBeLessThan(r?.bytesBefore ?? 0);
      const meta = await sharp(readFileSync(r?.output ?? '')).metadata();
      expect(meta.format).toBe('webp');
    }
    expect(report.totals.savedBytes).toBe(report.totals.bytesBefore - report.totals.bytesAfter);
    expect(report.totals.savedBytes).toBeGreaterThan(0);
  });

  test('animated GIF → WebP stays animated', async () => {
    const sharp = await sharpLib();
    writeFileSync(join(src, 'loop.gif'), readFileSync(ANIMATED_GIF));

    const report = await optimizeLocalFiles({ inputs: [src], out, optimize: { toFormat: 'webp' } });

    const r = report.results[0];
    expect(r.status).toBe('written');
    expect(r.output).toBe(join(out, 'loop.gif.webp'));
    const meta = await sharp(readFileSync(r.output), { animated: true }).metadata();
    expect(meta.format).toBe('webp');
    expect(meta.pages).toBe(4);
  });

  test('animated GIF → JPEG is skipped (animated), not failed', async () => {
    writeFileSync(join(src, 'loop.gif'), readFileSync(ANIMATED_GIF));

    const report = await optimizeLocalFiles({ inputs: [src], out, optimize: { toFormat: 'jpeg' } });

    expect(report.results[0].status).toBe('skipped');
    expect(report.results[0].skipReason).toBe('animated');
    expect(report.totals.failed).toBe(0);
    expect(existsSync(join(out, 'loop.gif.jpg'))).toBe(false);
  });

  test('SVG is skipped as unsupported; non-image files are ignored', async () => {
    writeFileSync(join(src, 'logo.svg'), SVG);
    writeFileSync(join(src, 'notes.txt'), 'hello');
    writeFileSync(join(src, 'shot.png'), await makePng());

    const report = await optimizeLocalFiles({ inputs: [src], out, optimize: { toFormat: 'webp' } });

    const svg = report.results.find((r) => r.relativePath === 'logo.svg');
    expect(svg?.status).toBe('skipped');
    expect(svg?.skipReason).toBe('unsupported-format');
    expect(report.totals.ignored).toBe(1);
    expect(report.totals.written).toBe(1);
    expect(report.results.some((r) => r.relativePath === 'notes.txt')).toBe(false);
    expect(existsSync(join(out, 'logo.svg.webp'))).toBe(false);
  });

  test('output larger than the input is not written; the skip is cached', async () => {
    writeFileSync(join(src, 'tiny.webp'), await makeTinyWebp());
    const opts = { inputs: [src], out, optimize: { toFormat: 'webp' as const, quality: 100 } };

    const first = await optimizeLocalFiles(opts);
    expect(first.results[0].status).toBe('skipped');
    expect(first.results[0].skipReason).toBe('larger-than-input');
    expect(existsSync(join(out, 'tiny.webp'))).toBe(false);

    const second = await optimizeLocalFiles(opts);
    expect(second.results[0].skipReason).toBe('larger-than-input');
    expect(second.results[0].appliedSteps).toBeUndefined(); // cached: no encode ran
  });

  test('incremental: up-to-date outputs are skipped until the input, options or --force change', async () => {
    const input = join(src, 'shot.png');
    writeFileSync(input, await makePng());
    const opts = { inputs: [src], out, optimize: { toFormat: 'webp' as const, quality: 85 } };

    expect((await optimizeLocalFiles(opts)).totals.written).toBe(1);

    const again = await optimizeLocalFiles(opts);
    expect(again.results[0].status).toBe('skipped');
    expect(again.results[0].skipReason).toBe('up-to-date');
    expect(again.results[0].bytesAfter).toBeGreaterThan(0);
    expect(again.totals.written).toBe(0);

    // --force redoes it.
    expect((await optimizeLocalFiles({ ...opts, force: true })).totals.written).toBe(1);

    // Different options redo it.
    const requality = await optimizeLocalFiles({
      ...opts,
      optimize: { toFormat: 'webp', quality: 60 },
    });
    expect(requality.totals.written).toBe(1);

    // A newer input redoes it.
    const future = new Date(Date.now() + 60_000);
    utimesSync(input, future, future);
    const touched = await optimizeLocalFiles({
      ...opts,
      optimize: { toFormat: 'webp', quality: 60 },
    });
    expect(touched.totals.written).toBe(1);

    expect(existsSync(join(out, LOCAL_MANIFEST_FILENAME))).toBe(true);
  });

  test('dry-run plans without writing', async () => {
    writeFileSync(join(src, 'shot.png'), await makePng());
    writeFileSync(join(src, 'logo.svg'), SVG);

    const report = await optimizeLocalFiles({
      inputs: [src],
      out,
      optimize: { toFormat: 'webp' },
      dryRun: true,
    });

    expect(report.totals.planned).toBe(1);
    expect(report.totals.skipped).toBe(1);
    expect(existsSync(out)).toBe(false);
  });

  test('a file input mirrors to its basename; --out inside an input folder is not re-read', async () => {
    writeFileSync(join(src, 'shot.png'), await makePng());
    const nestedOut = join(src, '.webp');

    const first = await optimizeLocalFiles({
      inputs: [src],
      out: nestedOut,
      optimize: { toFormat: 'webp' },
    });
    expect(first.totals.files).toBe(1);

    const second = await optimizeLocalFiles({
      inputs: [src],
      out: nestedOut,
      optimize: { toFormat: 'webp' },
    });
    expect(second.totals.files).toBe(1);
    expect(second.results[0].skipReason).toBe('up-to-date');

    const single = await optimizeLocalFiles({
      inputs: [join(src, 'shot.png')],
      out,
      optimize: { toFormat: 'webp' },
    });
    expect(single.results[0].output).toBe(join(out, 'shot.png.webp'));
  });

  test('rejects a missing input and --out equal to an input folder', async () => {
    await expect(
      optimizeLocalFiles({ inputs: [join(root, 'nope')], out, optimize: {} }),
    ).rejects.toBeInstanceOf(LocalBatchUsageError);
    await expect(
      optimizeLocalFiles({ inputs: [src], out: src, optimize: { toFormat: 'webp' } }),
    ).rejects.toBeInstanceOf(LocalBatchUsageError);
  });

  test('a corrupt image fails that file only', async () => {
    writeFileSync(join(src, 'broken.png'), Buffer.from('not a png'));
    writeFileSync(join(src, 'shot.png'), await makePng());

    const report = await optimizeLocalFiles({ inputs: [src], out, optimize: { toFormat: 'webp' } });

    expect(report.totals.failed).toBe(1);
    expect(report.totals.written).toBe(1);
    expect(report.results.find((r) => r.relativePath === 'broken.png')?.status).toBe('failed');
  });
});

describe('CLI: localpress optimize --input … --out … (no site configured)', () => {
  function run(args: string[]): {
    stdout: string;
    stderr: string;
    exitCode: number;
    configDir: string;
  } {
    const configDir = join(root, 'xdg');
    mkdirSync(configDir, { recursive: true });
    const result = childProcess.spawnSync('bun', ['run', CLI_ENTRY, ...args], {
      encoding: 'utf-8',
      env: { ...process.env, XDG_CONFIG_HOME: configDir },
      timeout: 60_000,
    });
    return {
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      exitCode: result.status ?? 1,
      configDir,
    };
  }

  test('converts a folder with --json and never touches site config', async () => {
    writeFileSync(join(src, '2024', '05', 'shot.png'), await makePng());
    writeFileSync(join(src, 'loop.gif'), readFileSync(ANIMATED_GIF));
    writeFileSync(join(src, 'logo.svg'), SVG);

    const { stdout, stderr, exitCode, configDir } = run([
      'optimize',
      '--input',
      src,
      '--out',
      out,
      '--to',
      'webp',
      '--quality',
      '85',
      '--json',
    ]);

    expect(stderr).toBe('');
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.trim());
    expect(parsed.mode).toBe('local');
    expect(parsed.totals.written).toBe(2);
    expect(parsed.totals.skipped).toBe(1);
    expect(parsed.totals.failed).toBe(0);
    const svg = parsed.results.find((r: { relativePath: string }) => r.relativePath === 'logo.svg');
    expect(svg.skipReason).toBe('unsupported-format');
    expect(existsSync(join(out, '2024', '05', 'shot.png.webp'))).toBe(true);
    expect(existsSync(join(out, 'loop.gif.webp'))).toBe(true);
    // No site config was loaded or created.
    expect(readdirSync(configDir)).toEqual([]);
  }, 60_000);

  test('exits 1 when a file fails, 2 on usage errors', async () => {
    writeFileSync(join(src, 'broken.png'), Buffer.from('not a png'));
    expect(run(['optimize', '--input', src, '--out', out, '--json']).exitCode).toBe(1);

    expect(run(['optimize', '--input', src]).exitCode).toBe(2);
    expect(run(['optimize', '--input', src, '--out', out, '--all']).exitCode).toBe(2);
    expect(run(['optimize', '--input', src, '--out', out, '--to', 'gif']).exitCode).toBe(2);
    expect(run(['optimize', '--input', join(root, 'missing'), '--out', out]).exitCode).toBe(2);
  }, 60_000);

  test('--dry-run --json uses the shared dry-run payload and writes nothing', async () => {
    writeFileSync(join(src, 'shot.png'), await makePng());

    const { stdout, exitCode } = run([
      'optimize',
      '--input',
      src,
      '--out',
      out,
      '--to',
      'webp',
      '--dry-run',
      '--json',
    ]);

    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.trim());
    expect(parsed.dryRun).toBe(true);
    expect(parsed.changes.operation).toBe('optimize.local');
    expect(parsed.changes.count).toBe(1);
    expect(existsSync(out)).toBe(false);
  }, 60_000);
});
