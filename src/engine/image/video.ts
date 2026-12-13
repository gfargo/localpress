/**
 * Animated GIF → muted, looping web video (MP4/H.264 or WebM/VP9) via the
 * system `ffmpeg` binary.
 *
 * An animated GIF is a poor video codec: a screen recording that is 1 MB as a
 * GIF is typically a few hundred KB as animated WebP and well under 100 KB as
 * H.264. A page can play the result with
 * `<video autoplay muted loop playsinline poster="…">`.
 *
 * ffmpeg is spawned, not bundled: it is detected at runtime (an explicit
 * `ffmpegPath`, then `LOCALPRESS_FFMPEG`, then `ffmpeg` on PATH). When it is
 * missing, or lacks the needed encoder, {@link FfmpegUnavailableError} is
 * thrown — the same way the engine reports a missing sharp with
 * `SharpNotInstalledError` — and the batch runner turns that into a per-file
 * skip. ffmpeg.wasm was not used: its single-threaded x264 is far too slow
 * for a build over dozens of GIFs.
 *
 * Output shape:
 * - Transparent pixels are flattened onto `background` (default white):
 *   yuv420p has no alpha channel.
 * - Dimensions are made even (H.264 in yuv420p requires it): an odd edge is
 *   padded by one pixel of `background`; `maxWidth`/`maxHeight` downscale to
 *   even sizes directly.
 * - Frame timing comes from the GIF's own delays (variable frame rate).
 * - No audio track, no metadata; MP4 gets `+faststart` so playback can start
 *   before the whole file arrives.
 * - The first frame is also returned as a PNG (before chroma subsampling) so
 *   callers can write a poster image with the same size as the video.
 */

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readGifInfo } from './gif.ts';

export type VideoFormat = 'mp4' | 'webm';

export interface GifToVideoOptions {
  /** Container/codec. `mp4` = H.264 (plays everywhere, the default); `webm` = VP9. */
  format?: VideoFormat;
  /**
   * Constant rate factor: lower is higher quality and larger. Defaults:
   * 23 for H.264, 31 for VP9 (about the same SSIM on screen recordings).
   */
  crf?: number;
  /** Colour that transparent pixels and padding are flattened onto. Default `#ffffff`. */
  background?: string;
  /** Downscale to fit inside this width (never enlarges). */
  maxWidth?: number;
  /** Downscale to fit inside this height (never enlarges). */
  maxHeight?: number;
  /** ffmpeg binary. Default: `LOCALPRESS_FFMPEG`, then `ffmpeg` on PATH. */
  ffmpegPath?: string;
  /** Kill ffmpeg after this many milliseconds. Default: no limit. */
  timeoutMs?: number;
}

export interface GifToVideoResult {
  bytes: Buffer;
  /** First frame as PNG, same size as the video, already flattened. */
  posterPng: Buffer;
  format: VideoFormat;
  mimeType: 'video/mp4' | 'video/webm';
  codec: 'h264' | 'vp9';
  width: number;
  height: number;
  /** Source GIF's logical size. */
  sourceWidth: number;
  sourceHeight: number;
}

export interface FfmpegInfo {
  path: string;
  /** e.g. "6.1.1" or "n7.0-…"; whatever `ffmpeg -version` prints. */
  version: string;
  encoders: { h264: boolean; vp9: boolean };
}

export const DEFAULT_VIDEO_CRF: Record<VideoFormat, number> = { mp4: 23, webm: 31 };

const VIDEO_MIME: Record<VideoFormat, GifToVideoResult['mimeType']> = {
  mp4: 'video/mp4',
  webm: 'video/webm',
};
const VIDEO_CODEC: Record<VideoFormat, GifToVideoResult['codec']> = { mp4: 'h264', webm: 'vp9' };
const ENCODER_NAME: Record<VideoFormat, string> = { mp4: 'libx264', webm: 'libvpx-vp9' };

/** Thrown when ffmpeg can't be run, or was built without the needed encoder. */
export class FfmpegUnavailableError extends Error {
  readonly reason: 'not-found' | 'missing-encoder';
  constructor(reason: 'not-found' | 'missing-encoder', detail: string) {
    super(
      [
        detail,
        '',
        'GIF-to-video conversion needs the ffmpeg binary with libx264 (MP4) or libvpx-vp9 (WebM).',
        'Install it:',
        '  macOS:          brew install ffmpeg',
        '  Debian/Ubuntu:  sudo apt-get install ffmpeg',
        '  Windows:        winget install ffmpeg',
        'or point LOCALPRESS_FFMPEG at a binary.',
      ].join('\n'),
    );
    this.name = 'FfmpegUnavailableError';
    this.reason = reason;
  }
}

/** Resolve which ffmpeg binary to run. */
export function resolveFfmpegPath(explicit?: string): string {
  return explicit || process.env.LOCALPRESS_FFMPEG || 'ffmpeg';
}

const probeCache = new Map<string, Promise<FfmpegInfo>>();

/**
 * Find ffmpeg and list the encoders this feature cares about. Cached per
 * binary path for the life of the process. Rejects with
 * {@link FfmpegUnavailableError} when the binary can't be run.
 */
export function probeFfmpeg(ffmpegPath?: string): Promise<FfmpegInfo> {
  const path = resolveFfmpegPath(ffmpegPath);
  let cached = probeCache.get(path);
  if (!cached) {
    cached = (async () => {
      let versionOut: string;
      let encodersOut: string;
      try {
        versionOut = (await run(path, ['-hide_banner', '-version'])).stdout;
        encodersOut = (await run(path, ['-hide_banner', '-encoders'])).stdout;
      } catch (err) {
        throw new FfmpegUnavailableError(
          'not-found',
          `Could not run ffmpeg (${path}): ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`,
        );
      }
      const version = /ffmpeg version (\S+)/.exec(versionOut)?.[1] ?? 'unknown';
      return {
        path,
        version,
        encoders: {
          h264: /\slibx264\s/.test(encodersOut),
          vp9: /\slibvpx-vp9\s/.test(encodersOut),
        },
      };
    })();
    probeCache.set(path, cached);
    // Don't cache failures: a later call (after an install) should look again.
    cached.catch(() => probeCache.delete(path));
  }
  return cached;
}

/** Whether ffmpeg is runnable and has the encoder for `format` (default mp4). */
export async function isFfmpegAvailable(
  format: VideoFormat = 'mp4',
  ffmpegPath?: string,
): Promise<boolean> {
  try {
    const info = await probeFfmpeg(ffmpegPath);
    return format === 'mp4' ? info.encoders.h264 : info.encoders.vp9;
  } catch {
    return false;
  }
}

/**
 * Compute the output size for a GIF of `width`×`height`: fit inside
 * maxWidth/maxHeight without enlarging, then make both edges even.
 */
export function videoDimensions(
  width: number,
  height: number,
  opts: Pick<GifToVideoOptions, 'maxWidth' | 'maxHeight'> = {},
): { width: number; height: number; resized: boolean } {
  const scale = Math.min(
    1,
    opts.maxWidth ? opts.maxWidth / width : 1,
    opts.maxHeight ? opts.maxHeight / height : 1,
  );
  if (scale < 1) {
    // Round down to even so the result never exceeds the bounds.
    const even = (n: number) => Math.max(2, 2 * Math.floor(n / 2));
    return { width: even(width * scale), height: even(height * scale), resized: true };
  }
  return { width: width + (width % 2), height: height + (height % 2), resized: false };
}

/** Normalize a `#rgb`/`#rrggbb` colour to `[r, g, b]`. */
function parseColor(color: string): [number, number, number] {
  let hex = color.trim().replace(/^#/, '').toLowerCase();
  if (/^[0-9a-f]{3}$/.test(hex)) hex = [...hex].map((c) => c + c).join('');
  if (!/^[0-9a-f]{6}$/.test(hex)) {
    throw new Error(`Invalid background colour "${color}"; use #rrggbb.`);
  }
  return [0, 2, 4].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
}

/**
 * Convert an animated GIF on disk to a muted looping video. The caller
 * decides whether the GIF is animated (see `readGifInfo`); a single-frame GIF
 * converts fine but makes a one-frame video.
 */
export async function convertGifToVideo(
  inputPath: string,
  opts: GifToVideoOptions = {},
): Promise<GifToVideoResult> {
  const format: VideoFormat = opts.format ?? 'mp4';
  if (format !== 'mp4' && format !== 'webm') {
    throw new Error(`Unsupported video format "${format}"; use mp4 or webm.`);
  }
  const crf = opts.crf ?? DEFAULT_VIDEO_CRF[format];
  const maxCrf = format === 'mp4' ? 51 : 63;
  if (!Number.isInteger(crf) || crf < 0 || crf > maxCrf) {
    throw new Error(`Invalid CRF ${crf} for ${format}; use an integer from 0 to ${maxCrf}.`);
  }
  const [r, g, b] = parseColor(opts.background ?? '#ffffff');

  const ffmpeg = await probeFfmpeg(opts.ffmpegPath);
  if (!(format === 'mp4' ? ffmpeg.encoders.h264 : ffmpeg.encoders.vp9)) {
    throw new FfmpegUnavailableError(
      'missing-encoder',
      `ffmpeg at ${ffmpeg.path} (${ffmpeg.version}) has no ${ENCODER_NAME[format]} encoder.`,
    );
  }

  const gif = readGifInfo(await readFile(inputPath), 1);
  if (!gif || gif.width === 0 || gif.height === 0) {
    throw new Error(`Not a readable GIF: ${inputPath}`);
  }
  const dims = videoDimensions(gif.width, gif.height, opts);
  const hex = `0x${[r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('')}`;

  // Flatten alpha onto the background with a solid copy of the same stream
  // (same timestamps, so frame timing is untouched), size it, then split:
  // one branch is encoded, the other gives the poster frame in RGB.
  const sizeFilter = dims.resized
    ? `scale=${dims.width}:${dims.height}:flags=lanczos`
    : `pad=${dims.width}:${dims.height}:0:0:color=${hex}`;
  const filter = [
    '[0:v]format=rgba,split=2[fg][bgsrc]',
    `[bgsrc]lutrgb=r=${r}:g=${g}:b=${b}:a=255[bg]`,
    `[bg][fg]overlay=format=rgb,${sizeFilter},split=2[v0][p0]`,
    '[v0]format=yuv420p[vout]',
    '[p0]format=rgb24[pout]',
  ].join(';');

  const codecArgs =
    format === 'mp4'
      ? [
          '-c:v',
          'libx264',
          '-preset',
          'slow',
          '-crf',
          String(crf),
          '-profile:v',
          'high',
          '-pix_fmt',
          'yuv420p',
          '-movflags',
          '+faststart',
        ]
      : [
          '-c:v',
          'libvpx-vp9',
          '-crf',
          String(crf),
          '-b:v',
          '0',
          '-pix_fmt',
          'yuv420p',
          '-row-mt',
          '1',
          '-deadline',
          'good',
          '-cpu-used',
          '2',
        ];

  const work = await mkdtemp(join(tmpdir(), 'localpress-gif2video-'));
  const videoPath = join(work, `out.${format}`);
  const posterPath = join(work, 'poster.png');
  try {
    await run(
      ffmpeg.path,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        '-y',
        '-i',
        `file:${inputPath}`,
        '-filter_complex',
        filter,
        '-map',
        '[vout]',
        '-an',
        '-map_metadata',
        '-1',
        ...codecArgs,
        `file:${videoPath}`,
        '-map',
        '[pout]',
        '-frames:v',
        '1',
        '-c:v',
        'png',
        '-f',
        'image2',
        '-update',
        '1',
        `file:${posterPath}`,
      ],
      opts.timeoutMs,
    ).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`ffmpeg failed converting ${inputPath}: ${msg}`);
    });
    const [bytes, posterPng] = await Promise.all([readFile(videoPath), readFile(posterPath)]);
    if (bytes.length === 0) throw new Error(`ffmpeg wrote an empty video for ${inputPath}`);
    return {
      bytes,
      posterPng,
      format,
      mimeType: VIDEO_MIME[format],
      codec: VIDEO_CODEC[format],
      width: dims.width,
      height: dims.height,
      sourceWidth: gif.width,
      sourceHeight: gif.height,
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

function run(
  file: string,
  args: string[],
  timeoutMs?: number,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      file,
      args,
      { maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs ?? 0, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          const tail = String(stderr ?? '')
            .trim()
            .split('\n')
            .slice(-5)
            .join('\n');
          reject(new Error(tail ? `${err.message}\n${tail}` : err.message));
          return;
        }
        resolvePromise({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}
