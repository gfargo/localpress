/**
 * Animated GIF → video (`gifToVideo` in optimizeLocalFiles, `--gif-to-video`
 * on the CLI). The ffmpeg-backed tests skip when ffmpeg isn't installed; CI
 * installs it and sets LOCALPRESS_REQUIRE_FFMPEG=1 so they can't silently skip
 * there.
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
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readGifInfo } from '../../src/engine/image/gif.ts';
import { LOCAL_MANIFEST_FILENAME, optimizeLocalFiles } from '../../src/engine/image/local-batch.ts';
import {
  FfmpegUnavailableError,
  convertGifToVideo,
  isFfmpegAvailable,
  probeFfmpeg,
  videoDimensions,
} from '../../src/engine/image/video.ts';

const FIXTURES = join(import.meta.dir, '..', 'fixtures', 'local-files');
/** 64×64, 4 frames, ~19 KB: a video of it is several times smaller. */
const ANIMATED_GIF = join(FIXTURES, 'animated.gif');
/** 63×47, 6 frames, transparent background with a moving red box, ~1 KB. */
const ODD_ALPHA_GIF = join(FIXTURES, 'animated-odd-alpha.gif');
const CLI_ENTRY = join(process.cwd(), 'src', 'cli', 'index.ts');
const MISSING_FFMPEG = '/nonexistent/localpress-test/ffmpeg';

const HAS_FFMPEG = (await isFfmpegAvailable('mp4')) && (await isFfmpegAvailable('webm'));
const withFfmpeg = test.skipIf(!HAS_FFMPEG);

async function sharpLib() {
  return (await import('sharp')).default;
}

/** A 160×120 gradient with light noise: big as PNG, much smaller as WebP. */
async function makePng(): Promise<Buffer> {
  const sharp = await sharpLib();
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
  return sharp(data, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
}

async function makeStillGif(): Promise<Buffer> {
  const sharp = await sharpLib();
  return sharp({ create: { width: 40, height: 30, channels: 3, background: '#3366cc' } })
    .gif()
    .toBuffer();
}

function ffprobe(path: string): Record<string, string> {
  const out = childProcess.execFileSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-count_frames',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=codec_name,pix_fmt,width,height,nb_read_frames',
      '-of',
      'default=noprint_wrappers=1',
      path,
    ],
    { encoding: 'utf-8' },
  );
  return Object.fromEntries(
    out
      .trim()
      .split('\n')
      .map((line) => line.split('=') as [string, string]),
  );
}

async function pixel(png: Buffer, x: number, y: number): Promise<number[]> {
  const sharp = await sharpLib();
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  const i = (y * info.width + x) * info.channels;
  return [...data.subarray(i, i + 3)];
}

let root: string;
let src: string;
let out: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'localpress-gif-video-'));
  src = join(root, 'uploads');
  out = join(root, 'cache');
  mkdirSync(src, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test('ffmpeg is installed where LOCALPRESS_REQUIRE_FFMPEG=1 (CI)', () => {
  if (process.env.LOCALPRESS_REQUIRE_FFMPEG === '1') expect(HAS_FFMPEG).toBe(true);
});

describe('readGifInfo', () => {
  test('reads size and tells animated from still', async () => {
    expect(readGifInfo(readFileSync(ANIMATED_GIF))).toEqual({
      width: 64,
      height: 64,
      frames: 2,
      animated: true,
    });
    expect(readGifInfo(readFileSync(ANIMATED_GIF), 100)?.frames).toBe(4);
    expect(readGifInfo(readFileSync(ODD_ALPHA_GIF), 100)).toMatchObject({
      width: 63,
      height: 47,
      frames: 6,
    });
    expect(readGifInfo(await makeStillGif())).toMatchObject({
      width: 40,
      height: 30,
      frames: 1,
      animated: false,
    });
  });

  test('returns null for non-GIF bytes and survives truncation', async () => {
    expect(readGifInfo(await makePng())).toBeNull();
    expect(readGifInfo(Buffer.from('GIF8'))).toBeNull();
    const gif = readFileSync(ANIMATED_GIF);
    const truncated = readGifInfo(gif.subarray(0, 200));
    expect(truncated?.width).toBe(64);
    expect(truncated?.animated).toBe(false);
  });
});

describe('videoDimensions', () => {
  test('pads odd sizes up to even, never enlarges', () => {
    expect(videoDimensions(63, 47)).toEqual({ width: 64, height: 48, resized: false });
    expect(videoDimensions(64, 64)).toEqual({ width: 64, height: 64, resized: false });
    expect(videoDimensions(400, 300, { maxWidth: 800 })).toEqual({
      width: 400,
      height: 300,
      resized: false,
    });
  });

  test('downscales to fit and lands on even sizes', () => {
    expect(videoDimensions(1200, 701, { maxWidth: 601 })).toEqual({
      width: 600,
      height: 350,
      resized: true,
    });
    expect(videoDimensions(1000, 500, { maxWidth: 800, maxHeight: 200 })).toEqual({
      width: 400,
      height: 200,
      resized: true,
    });
  });
});

describe('missing ffmpeg', () => {
  test('probe and convert throw FfmpegUnavailableError', async () => {
    expect(await isFfmpegAvailable('mp4', MISSING_FFMPEG)).toBe(false);
    await expect(probeFfmpeg(MISSING_FFMPEG)).rejects.toBeInstanceOf(FfmpegUnavailableError);
    const err = await convertGifToVideo(ANIMATED_GIF, { ffmpegPath: MISSING_FFMPEG }).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(FfmpegUnavailableError);
    expect(err.reason).toBe('not-found');
    expect(err.message).toContain('brew install ffmpeg');
  });

  test('the batch skips animated GIFs and still converts everything else', async () => {
    writeFileSync(join(src, 'loop.gif'), readFileSync(ANIMATED_GIF));
    writeFileSync(join(src, 'shot.png'), await makePng());

    const report = await optimizeLocalFiles({
      inputs: [src],
      out,
      optimize: { toFormat: 'webp' },
      gifToVideo: { ffmpegPath: MISSING_FFMPEG },
    });

    const gif = report.results.find((r) => r.relativePath === 'loop.gif');
    expect(gif?.status).toBe('skipped');
    expect(gif?.skipReason).toBe('ffmpeg-unavailable');
    expect(gif?.output).toBe(join(out, 'loop.gif.mp4'));
    expect(report.totals.failed).toBe(0);
    expect(report.totals.written).toBe(1);
    expect(existsSync(join(out, 'shot.png.webp'))).toBe(true);
    expect(existsSync(join(out, 'loop.gif.mp4'))).toBe(false);
  });
});

describe('convertGifToVideo', () => {
  withFfmpeg('MP4: H.264 yuv420p, faststart, all frames, poster', async () => {
    const result = await convertGifToVideo(ANIMATED_GIF);
    expect(result.format).toBe('mp4');
    expect(result.mimeType).toBe('video/mp4');
    expect(result.codec).toBe('h264');
    expect([result.width, result.height]).toEqual([64, 64]);
    expect(result.bytes.length).toBeLessThan(readFileSync(ANIMATED_GIF).length);

    // ISO BMFF with the moov atom ahead of mdat (+faststart).
    expect(result.bytes.subarray(4, 8).toString('latin1')).toBe('ftyp');
    const moov = result.bytes.indexOf('moov');
    const mdat = result.bytes.indexOf('mdat');
    expect(moov).toBeGreaterThan(0);
    expect(moov).toBeLessThan(mdat);

    const path = join(root, 'out.mp4');
    writeFileSync(path, result.bytes);
    expect(ffprobe(path)).toEqual({
      codec_name: 'h264',
      width: '64',
      height: '64',
      pix_fmt: 'yuv420p',
      nb_read_frames: '4',
    });

    const sharp = await sharpLib();
    const poster = await sharp(result.posterPng).metadata();
    expect([poster.format, poster.width, poster.height]).toEqual(['png', 64, 64]);
  });

  withFfmpeg(
    'odd size is padded to even; transparency is flattened onto the background',
    async () => {
      const white = await convertGifToVideo(ODD_ALPHA_GIF);
      expect([white.width, white.height]).toEqual([64, 48]);
      expect([white.sourceWidth, white.sourceHeight]).toEqual([63, 47]);
      // Transparent corner → white; the box → red; the padding column → white.
      expect(await pixel(white.posterPng, 0, 0)).toEqual([255, 255, 255]);
      expect(await pixel(white.posterPng, 10, 15)).toEqual([255, 0, 0]);
      expect(await pixel(white.posterPng, 63, 47)).toEqual([255, 255, 255]);

      const black = await convertGifToVideo(ODD_ALPHA_GIF, { background: '#000' });
      expect(await pixel(black.posterPng, 0, 0)).toEqual([0, 0, 0]);

      const path = join(root, 'odd.mp4');
      writeFileSync(path, white.bytes);
      expect(ffprobe(path)).toMatchObject({ width: '64', height: '48', nb_read_frames: '6' });
    },
  );

  withFfmpeg('WebM: VP9', async () => {
    const result = await convertGifToVideo(ANIMATED_GIF, { format: 'webm' });
    expect(result.mimeType).toBe('video/webm');
    expect(result.bytes.subarray(0, 4).toString('hex')).toBe('1a45dfa3'); // EBML
    const path = join(root, 'out.webm');
    writeFileSync(path, result.bytes);
    expect(ffprobe(path)).toMatchObject({ codec_name: 'vp9', pix_fmt: 'yuv420p' });
  });

  withFfmpeg('maxWidth downscales', async () => {
    const result = await convertGifToVideo(ANIMATED_GIF, { maxWidth: 33 });
    expect([result.width, result.height]).toEqual([32, 32]);
  });

  test('rejects bad options before running ffmpeg', async () => {
    await expect(convertGifToVideo(ANIMATED_GIF, { crf: 99 })).rejects.toThrow(/CRF/);
    await expect(convertGifToVideo(ANIMATED_GIF, { background: 'red' })).rejects.toThrow(
      /background/,
    );
  });
});

describe('optimizeLocalFiles with gifToVideo', () => {
  withFfmpeg('animated GIFs → MP4 + poster; stills (and still GIFs) → WebP', async () => {
    const sharp = await sharpLib();
    mkdirSync(join(src, 'blog'));
    writeFileSync(join(src, 'blog', 'loop.gif'), readFileSync(ANIMATED_GIF));
    writeFileSync(join(src, 'badge.gif'), await makeStillGif());
    writeFileSync(join(src, 'shot.png'), await makePng());

    const report = await optimizeLocalFiles({
      inputs: [src],
      out,
      optimize: { toFormat: 'webp', quality: 80 },
      gifToVideo: {},
    });

    expect(report.totals.failed).toBe(0);
    expect(report.gifToVideo).toEqual({});
    const loop = report.results.find((r) => r.relativePath === join('blog', 'loop.gif'));
    expect(loop?.status).toBe('written');
    expect(loop?.format).toBe('mp4');
    expect(loop?.output).toBe(join(out, 'blog', 'loop.gif.mp4'));
    expect(loop?.bytesAfter).toBeLessThan(loop?.bytesBefore ?? 0);
    expect(loop?.video).toMatchObject({
      format: 'mp4',
      mimeType: 'video/mp4',
      codec: 'h264',
      width: 64,
      height: 64,
      sourceWidth: 64,
      sourceHeight: 64,
      poster: join(out, 'blog', 'loop.gif.poster.webp'),
    });
    expect(loop?.video?.posterBytes).toBeGreaterThan(0);
    const poster = await sharp(readFileSync(loop?.video?.poster ?? '')).metadata();
    expect([poster.format, poster.width, poster.height]).toEqual(['webp', 64, 64]);

    const badge = report.results.find((r) => r.relativePath === 'badge.gif');
    expect(badge?.video).toBeUndefined();
    expect(badge?.output).toBe(join(out, 'badge.gif.webp'));
    const shot = report.results.find((r) => r.relativePath === 'shot.png');
    expect(shot?.output).toBe(join(out, 'shot.png.webp'));

    const manifest = JSON.parse(readFileSync(join(out, LOCAL_MANIFEST_FILENAME), 'utf-8'));
    expect(manifest.entries['blog/loop.gif.mp4'].video).toMatchObject({
      width: 64,
      height: 64,
      poster: 'blog/loop.gif.poster.webp',
    });
  });

  withFfmpeg('second run is up to date and still reports the video size and poster', async () => {
    writeFileSync(join(src, 'loop.gif'), readFileSync(ANIMATED_GIF));
    const opts = { inputs: [src], out, optimize: {}, gifToVideo: {} };
    const first = await optimizeLocalFiles(opts);
    expect(first.results[0].status).toBe('written');

    const second = await optimizeLocalFiles(opts);
    expect(second.results[0].skipReason).toBe('up-to-date');
    expect(second.results[0].video).toEqual(first.results[0].video);
    expect(second.results[0].bytesAfter).toBe(first.results[0].bytesAfter);

    // A missing poster or a changed CRF re-runs.
    rmSync(join(out, 'loop.gif.poster.webp'));
    expect((await optimizeLocalFiles(opts)).results[0].status).toBe('written');
    const crf = await optimizeLocalFiles({ ...opts, gifToVideo: { crf: 30 } });
    expect(crf.results[0].status).toBe('written');
    expect(crf.results[0].appliedSteps?.[0]).toBe('ffmpeg(h264,crf=30)');
  });

  withFfmpeg('switching modes removes the other mode’s outputs', async () => {
    writeFileSync(join(src, 'loop.gif'), readFileSync(ANIMATED_GIF));
    const optimize = { toFormat: 'webp' as const };

    await optimizeLocalFiles({ inputs: [src], out, optimize });
    expect(existsSync(join(out, 'loop.gif.webp'))).toBe(true);

    await optimizeLocalFiles({ inputs: [src], out, optimize, gifToVideo: {} });
    expect(readdirSync(out).sort()).toEqual([
      LOCAL_MANIFEST_FILENAME,
      'loop.gif.mp4',
      'loop.gif.poster.webp',
    ]);

    await optimizeLocalFiles({ inputs: [src], out, optimize, gifToVideo: { format: 'webm' } });
    expect(readdirSync(out).sort()).toEqual([
      LOCAL_MANIFEST_FILENAME,
      'loop.gif.poster.webp',
      'loop.gif.webm',
    ]);

    // Video off again: the GIF goes back to animated WebP; video and poster go.
    await optimizeLocalFiles({ inputs: [src], out, optimize, force: true });
    expect(readdirSync(out).sort()).toEqual([LOCAL_MANIFEST_FILENAME, 'loop.gif.webp']);
  });

  withFfmpeg('a video that is not smaller is not written; a stale one is deleted', async () => {
    // The ~1 KB GIF beats any MP4 (container overhead alone is close to that).
    writeFileSync(join(src, 'tiny.gif'), readFileSync(ODD_ALPHA_GIF));
    mkdirSync(out);
    writeFileSync(join(out, 'tiny.gif.mp4'), 'stale');
    writeFileSync(join(out, 'tiny.gif.poster.webp'), 'stale');
    const opts = { inputs: [src], out, optimize: {}, gifToVideo: {}, force: true };

    const first = await optimizeLocalFiles(opts);
    expect(first.results[0].skipReason).toBe('larger-than-input');
    expect(existsSync(join(out, 'tiny.gif.mp4'))).toBe(false);
    expect(existsSync(join(out, 'tiny.gif.poster.webp'))).toBe(false);

    const second = await optimizeLocalFiles({ ...opts, force: false });
    expect(second.results[0].skipReason).toBe('larger-than-input');
    expect(second.results[0].message).toContain('cached');
  });

  withFfmpeg('dry-run plans the video with its size and writes nothing', async () => {
    writeFileSync(join(src, 'odd.gif'), readFileSync(ODD_ALPHA_GIF));
    const report = await optimizeLocalFiles({
      inputs: [src],
      out,
      optimize: {},
      gifToVideo: { poster: false },
      dryRun: true,
    });
    expect(report.results[0]).toMatchObject({
      status: 'planned',
      output: join(out, 'odd.gif.mp4'),
      video: { width: 64, height: 48, poster: null, posterBytes: null },
    });
    expect(existsSync(out)).toBe(false);
  });
});

describe('CLI --gif-to-video', () => {
  function run(
    args: string[],
    env: Record<string, string> = {},
  ): { stdout: string; stderr: string; exitCode: number } {
    const configDir = join(root, 'xdg');
    mkdirSync(configDir, { recursive: true });
    const result = childProcess.spawnSync('bun', ['run', CLI_ENTRY, ...args], {
      encoding: 'utf-8',
      env: { ...process.env, XDG_CONFIG_HOME: configDir, ...env },
      timeout: 60_000,
    });
    return {
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      exitCode: result.status ?? 1,
    };
  }

  withFfmpeg(
    'writes MP4 + poster and reports video info in --json',
    async () => {
      writeFileSync(join(src, 'loop.gif'), readFileSync(ANIMATED_GIF));
      writeFileSync(join(src, 'shot.png'), await makePng());

      const { stdout, exitCode } = run([
        'optimize',
        '--input',
        src,
        '--out',
        out,
        '--to',
        'webp',
        '--gif-to-video',
        '--json',
      ]);

      expect(exitCode).toBe(0);
      const parsed = JSON.parse(stdout.trim());
      expect(parsed.gifToVideo).toMatchObject({ format: 'mp4', poster: true });
      const loop = parsed.results.find(
        (r: { relativePath: string }) => r.relativePath === 'loop.gif',
      );
      expect(loop.status).toBe('written');
      expect(loop.video).toMatchObject({ format: 'mp4', width: 64, height: 64 });
      expect(existsSync(join(out, 'loop.gif.mp4'))).toBe(true);
      expect(existsSync(join(out, 'loop.gif.poster.webp'))).toBe(true);
      expect(existsSync(join(out, 'shot.png.webp'))).toBe(true);
    },
    60_000,
  );

  test('usage errors exit 2', () => {
    writeFileSync(join(src, 'loop.gif'), readFileSync(ANIMATED_GIF));
    const local = ['optimize', '--input', src, '--out', out];
    expect(run([...local, '--gif-to-video', 'gif']).exitCode).toBe(2);
    expect(run([...local, '--video-crf', '20']).exitCode).toBe(2);
    expect(run([...local, '--gif-to-video', '--video-crf', '70']).exitCode).toBe(2);
    expect(run([...local, '--gif-to-video', '--video-background', 'red']).exitCode).toBe(2);
    // Local-only flags are rejected in WordPress mode instead of ignored.
    expect(run(['optimize', '123', '--gif-to-video']).exitCode).toBe(2);
  }, 60_000);

  test('exits 1 with an install hint when ffmpeg is missing', () => {
    writeFileSync(join(src, 'loop.gif'), readFileSync(ANIMATED_GIF));
    const { exitCode, stderr } = run(['optimize', '--input', src, '--out', out, '--gif-to-video'], {
      LOCALPRESS_FFMPEG: MISSING_FFMPEG,
    });
    expect(exitCode).toBe(1);
    expect(stderr).toContain('ffmpeg');
    expect(stderr).toContain('brew install ffmpeg');
    expect(existsSync(join(out, 'loop.gif.mp4'))).toBe(false);
  }, 60_000);
});
