/**
 * Local-files batch optimization: run the image engine over files and folders
 * on disk, writing results into a mirrored output folder.
 *
 * This is the engine behind `localpress optimize --input <paths...> --out <dir>`.
 * Like the rest of `src/engine/image`, it knows nothing about WordPress, the
 * site config or the CLI — it never makes a network call, so a static-site
 * build can call the prebuilt binary over a folder of uploads.
 *
 * Output naming: the target extension is appended to the full source name, so
 * `blog/foo.png` → `<out>/blog/foo.png.webp`. Appending (rather than swapping
 * the extension) keeps `foo.png` and `foo.jpg` from colliding on `foo.webp`,
 * and lets a consumer find the converted file from the original path alone.
 * When the output format matches the source extension (no conversion, or
 * `foo.webp --to webp`) the name is kept as is: `foo.webp` → `<out>/foo.webp`.
 *
 * Incremental: a file is skipped when its output exists and is at least as new
 * as the input, unless `force` is set. A small manifest in the output folder
 * (`.localpress-optimize.json`) remembers the options each output was made
 * with — so changing `--quality` re-runs instead of serving stale files — and
 * which inputs were left alone because the result came out larger, so those
 * aren't re-encoded on every run.
 *
 * Animated GIFs → video (opt-in, `gifToVideo`): animated GIFs become a muted
 * looping MP4 (H.264) or WebM (VP9) via the system ffmpeg, plus a first-frame
 * poster, while still images (single-frame GIFs included) keep going through
 * `optimize`. Naming follows the same rule: `loop.gif` → `loop.gif.mp4`, with
 * the poster at `loop.gif.poster.webp`. The result's `video` field carries the
 * size and poster path a page needs to swap `<img>` for `<video>`.
 */

import { randomBytes } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { readGifInfo } from './gif.ts';
import { AnimatedImageError, UnsupportedFormatError, optimizeImage } from './optimize.ts';
import type { ImageFormat, OptimizeOptions } from './types.ts';
import {
  DEFAULT_VIDEO_CRF,
  FfmpegUnavailableError,
  type GifToVideoResult,
  type VideoFormat,
  convertGifToVideo,
  probeFfmpeg,
  videoDimensions,
} from './video.ts';

/** Name of the manifest written at the root of the output folder. */
export const LOCAL_MANIFEST_FILENAME = '.localpress-optimize.json';

/** Source extensions the engine can decode and re-encode, mapped to MIME types. */
const OPTIMIZABLE_EXTENSIONS: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
};

/** Image extensions that are recognised but can't be encoded: reported as skips. */
const UNSUPPORTED_IMAGE_EXTENSIONS = new Set(['.svg', '.svgz', '.bmp', '.tif', '.tiff', '.ico']);

/** File extension written for each target format. */
const FORMAT_EXTENSIONS: Record<ImageFormat, string> = {
  webp: '.webp',
  avif: '.avif',
  jpeg: '.jpg',
  png: '.png',
  gif: '.gif',
};

/** Extensions that already denote a given format (so no suffix is appended). */
const FORMAT_SOURCE_EXTENSIONS: Record<ImageFormat, string[]> = {
  webp: ['.webp'],
  avif: ['.avif'],
  jpeg: ['.jpg', '.jpeg'],
  png: ['.png'],
  gif: ['.gif'],
};

export type LocalSkipReason =
  /** Output exists, is newer than the input, and was made with the same options. */
  | 'up-to-date'
  /** Animated source and a target format that can't hold animation. */
  | 'animated'
  /** SVG or another format the engine can't encode. */
  | 'unsupported-format'
  /** The optimized result was not smaller than the input; nothing was written. */
  | 'larger-than-input'
  /** `gifToVideo` is on but ffmpeg (or its H.264/VP9 encoder) isn't available. */
  | 'ffmpeg-unavailable';

/** Options for turning animated GIFs into video in {@link optimizeLocalFiles}. */
export interface LocalGifVideoOptions {
  /** `mp4` (H.264, plays everywhere; default) or `webm` (VP9). */
  format?: VideoFormat;
  /** Constant rate factor; default 23 (H.264) / 31 (VP9). Lower = better and larger. */
  crf?: number;
  /** Colour transparent pixels and odd-size padding are flattened onto. Default `#ffffff`. */
  background?: string;
  /** Write the first frame as `<name>.poster.webp`. Default true. */
  poster?: boolean;
  /** ffmpeg binary. Default: `LOCALPRESS_FFMPEG`, then `ffmpeg` on PATH. */
  ffmpegPath?: string;
}

/** What a page needs to play a converted GIF as `<video>`. */
export interface LocalVideoInfo {
  format: VideoFormat;
  mimeType: GifToVideoResult['mimeType'];
  codec: GifToVideoResult['codec'];
  /** Video size (even; after any maxWidth/maxHeight downscale). */
  width: number;
  height: number;
  /** The GIF's own size. */
  sourceWidth: number;
  sourceHeight: number;
  /** Absolute path of the poster (first frame, WebP); `null` when posters are off. */
  poster: string | null;
  /** Poster size in bytes; `null` when none was written (posters off, or dry-run). */
  posterBytes: number | null;
}

export interface LocalFileResult {
  /** Absolute path of the source file. */
  input: string;
  /** Absolute path of the output file (planned path when nothing was written). */
  output: string;
  /** Path relative to its input root; the same relative path is used under `out`. */
  relativePath: string;
  status: 'written' | 'skipped' | 'failed' | 'planned';
  /** Set when `status === 'skipped'`. */
  skipReason?: LocalSkipReason;
  /** Human-readable detail for skips and failures. */
  message?: string;
  bytesBefore: number;
  /** Size of the output file; `null` when none exists. */
  bytesAfter: number | null;
  savedBytes: number | null;
  savedRatio: number | null;
  /** Output format (target format, or the source format when no conversion; `mp4`/`webm` for GIF video). */
  format?: ImageFormat | VideoFormat;
  /** Set when an animated GIF was (or would be) converted to video. */
  video?: LocalVideoInfo;
  durationMs: number;
  appliedSteps?: string[];
  finalQuality?: number;
}

export interface LocalBatchTotals {
  /** Image files considered (written + skipped + failed + planned). */
  files: number;
  written: number;
  skipped: number;
  failed: number;
  planned: number;
  /** Non-image files found under the inputs and left alone. */
  ignored: number;
  /** Input bytes of files written this run. */
  bytesBefore: number;
  /** Output bytes of files written this run. */
  bytesAfter: number;
  savedBytes: number;
}

export interface LocalBatchReport {
  out: string;
  options: OptimizeOptions;
  /** The `gifToVideo` options in effect, when set. */
  gifToVideo?: LocalGifVideoOptions;
  totals: LocalBatchTotals;
  results: LocalFileResult[];
}

export interface LocalBatchOptions {
  /** Files and/or directories to process. Directories are walked recursively. */
  inputs: string[];
  /** Output root. Created if missing. */
  out: string;
  /** Engine options (format, quality, resize, encoder, …). */
  optimize: OptimizeOptions;
  /**
   * Convert animated GIFs to a muted looping video instead of running them
   * through `optimize` (needs ffmpeg). `maxWidth`/`maxHeight` from `optimize`
   * apply; `quality` sets the poster's WebP quality. Stills are unaffected.
   */
  gifToVideo?: LocalGifVideoOptions;
  /** Re-process even when the output is up to date. */
  force?: boolean;
  /** Report what would be written without encoding or writing anything. */
  dryRun?: boolean;
  /** Parallel workers. Default 1. */
  concurrency?: number;
  /** Called once per file as soon as its result is known (for progress output). */
  onResult?: (result: LocalFileResult) => void;
}

/** Thrown for bad inputs (missing path, output that would overwrite a source). */
export class LocalBatchUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalBatchUsageError';
  }
}

interface SourceFile {
  absPath: string;
  relativePath: string;
  /** MIME type from the extension; `null` for recognised-but-unencodable images. */
  mimeType: string | null;
}

interface ManifestEntry {
  /** JSON of the engine options the output was made with. */
  params: string;
  result: 'written' | 'larger-than-input';
  inputMtimeMs: number;
  inputSize: number;
  /** For GIF → video outputs: what an up-to-date skip reports back. */
  video?: {
    width: number;
    height: number;
    sourceWidth: number;
    sourceHeight: number;
    /** Poster path relative to the output root ('/'-separated), or null. */
    poster: string | null;
    posterBytes: number | null;
  };
}

interface Manifest {
  version: 1;
  entries: Record<string, ManifestEntry>;
}

/** Compute the output path for a source file relative to its input root. */
export function localOutputRelativePath(
  relativePath: string,
  sourceFormat: ImageFormat | undefined,
  targetFormat: ImageFormat | undefined,
): string {
  const format = targetFormat ?? sourceFormat;
  if (!format) return relativePath;
  const ext = extname(relativePath).toLowerCase();
  if (FORMAT_SOURCE_EXTENSIONS[format].includes(ext)) return relativePath;
  return `${relativePath}${FORMAT_EXTENSIONS[format]}`;
}

/** Map a file extension to the engine's format name, if it is one it can decode. */
function extensionToFormat(ext: string): ImageFormat | undefined {
  for (const [format, exts] of Object.entries(FORMAT_SOURCE_EXTENSIONS)) {
    if (exts.includes(ext)) return format as ImageFormat;
  }
  return undefined;
}

/**
 * Optimize every image under `opts.inputs` into `opts.out`. Per-file problems
 * (animated → non-animated target, SVG, larger output, decode errors) are
 * reported in the results rather than thrown; only bad arguments throw.
 */
export async function optimizeLocalFiles(opts: LocalBatchOptions): Promise<LocalBatchReport> {
  const outRoot = resolve(opts.out);
  const { sources, ignored } = await collectSources(opts.inputs, outRoot);
  const params = JSON.stringify(opts.optimize);
  const videoParams = opts.gifToVideo ? JSON.stringify(videoParamsOf(opts)) : '';
  const manifest = await readManifest(outRoot);
  const results: LocalFileResult[] = new Array(sources.length);

  await forEachConcurrent(sources, Math.max(1, opts.concurrency ?? 1), async (source, index) => {
    const result =
      source.mimeType === 'image/gif'
        ? await processGif(source, outRoot, opts, params, videoParams, manifest)
        : await processOne(source, outRoot, opts, params, manifest);
    results[index] = result;
    opts.onResult?.(result);
  });

  if (!opts.dryRun && sources.length > 0) {
    await writeManifest(outRoot, manifest);
  }

  const totals: LocalBatchTotals = {
    files: results.length,
    written: 0,
    skipped: 0,
    failed: 0,
    planned: 0,
    ignored,
    bytesBefore: 0,
    bytesAfter: 0,
    savedBytes: 0,
  };
  for (const r of results) {
    totals[r.status]++;
    if (r.status === 'written' && r.bytesAfter !== null) {
      totals.bytesBefore += r.bytesBefore;
      totals.bytesAfter += r.bytesAfter;
    }
  }
  totals.savedBytes = totals.bytesBefore - totals.bytesAfter;

  return {
    out: outRoot,
    options: opts.optimize,
    ...(opts.gifToVideo ? { gifToVideo: opts.gifToVideo } : {}),
    totals,
    results,
  };
}

/** The options a video output depends on (what the manifest compares). */
function videoParamsOf(opts: LocalBatchOptions) {
  const v = opts.gifToVideo ?? {};
  const format = v.format ?? 'mp4';
  return {
    gifToVideo: {
      format,
      crf: v.crf ?? DEFAULT_VIDEO_CRF[format],
      background: (v.background ?? '#ffffff').toLowerCase(),
      poster: v.poster !== false,
    },
    maxWidth: opts.optimize.maxWidth,
    maxHeight: opts.optimize.maxHeight,
    posterQuality: opts.optimize.quality,
  };
}

/**
 * A GIF: with `gifToVideo` on, animated → video; otherwise (or for a single
 * frame, or an unreadable header) the normal still path. Either way, outputs this run's mode no
 * longer produces (`.gif.webp` after switching to video, or `.gif.mp4` after
 * switching back) are removed once the new output is written, so a consumer
 * that checks for a sibling file never finds a stale one.
 */
async function processGif(
  source: SourceFile,
  outRoot: string,
  opts: LocalBatchOptions,
  params: string,
  videoParams: string,
  manifest: Manifest,
): Promise<LocalFileResult> {
  let animated = false;
  if (opts.gifToVideo) {
    try {
      animated = readGifInfo(await readFile(source.absPath))?.animated ?? false;
    } catch {
      // Unreadable: let the still path report the error.
    }
  }
  const result = animated
    ? await processGifVideo(source, outRoot, opts, videoParams, manifest)
    : await processOne(source, outRoot, opts, params, manifest);
  if (result.status === 'written') {
    await removeSiblingOutputs(source, outRoot, opts, manifest, result);
  }
  return result;
}

async function removeSiblingOutputs(
  source: SourceFile,
  outRoot: string,
  opts: LocalBatchOptions,
  manifest: Manifest,
  current: LocalFileResult,
): Promise<void> {
  const rel = source.relativePath;
  const candidates = [
    localOutputRelativePath(rel, 'gif', opts.optimize.toFormat),
    `${rel}.mp4`,
    `${rel}.webm`,
  ];
  const keep = new Set([resolve(current.output)]);
  if (current.video?.poster) keep.add(resolve(current.video.poster));
  for (const candidate of candidates) {
    const key = candidate.split(sep).join('/');
    const entry = manifest.entries[key];
    const path = join(outRoot, candidate);
    if (!entry || keep.has(resolve(path))) continue;
    await unlink(path).catch(() => {});
    if (entry.video?.poster) {
      const poster = join(outRoot, entry.video.poster);
      if (!keep.has(resolve(poster))) await unlink(poster).catch(() => {});
    }
    delete manifest.entries[key];
  }
}

async function processGifVideo(
  source: SourceFile,
  outRoot: string,
  opts: LocalBatchOptions,
  params: string,
  manifest: Manifest,
): Promise<LocalFileResult> {
  const startedAt = Date.now();
  const v = opts.gifToVideo ?? {};
  const format: VideoFormat = v.format ?? 'mp4';
  const wantPoster = v.poster !== false;
  const inputStat = await stat(source.absPath);
  const outRel = `${source.relativePath}.${format}`;
  const posterRel = `${source.relativePath}.poster.webp`;
  const outPath = join(outRoot, outRel);
  const posterPath = wantPoster ? join(outRoot, posterRel) : null;
  const manifestKey = outRel.split(sep).join('/');
  const posterKey = posterRel.split(sep).join('/');

  const done = (patch: Partial<LocalFileResult>): LocalFileResult => ({
    input: source.absPath,
    output: outPath,
    relativePath: source.relativePath,
    status: 'skipped',
    bytesBefore: inputStat.size,
    bytesAfter: null,
    savedBytes: null,
    savedRatio: null,
    format,
    ...patch,
    durationMs: Date.now() - startedAt,
  });
  const videoInfo = (
    dims: { width: number; height: number; sourceWidth: number; sourceHeight: number },
    posterBytes: number | null,
  ): LocalVideoInfo => ({
    format,
    mimeType: format === 'mp4' ? 'video/mp4' : 'video/webm',
    codec: format === 'mp4' ? 'h264' : 'vp9',
    width: dims.width,
    height: dims.height,
    sourceWidth: dims.sourceWidth,
    sourceHeight: dims.sourceHeight,
    poster: posterPath,
    posterBytes,
  });

  const entry = manifest.entries[manifestKey];
  if (!opts.force) {
    const outStat = await stat(outPath).catch(() => null);
    const posterOk = !posterPath || (await stat(posterPath).catch(() => null))?.isFile() === true;
    if (
      outStat?.isFile() &&
      outStat.mtimeMs >= inputStat.mtimeMs &&
      entry?.params === params &&
      entry.video &&
      posterOk
    ) {
      return done({
        ...withSizes({ skipReason: 'up-to-date' }, inputStat.size, outStat.size),
        video: videoInfo(entry.video, entry.video.posterBytes),
      });
    }
    if (
      entry?.result === 'larger-than-input' &&
      entry.params === params &&
      entry.inputMtimeMs === inputStat.mtimeMs &&
      entry.inputSize === inputStat.size
    ) {
      return done({
        skipReason: 'larger-than-input',
        message: 'Video was not smaller than the GIF (cached result); kept original.',
      });
    }
  }

  try {
    await probeFfmpeg(v.ffmpegPath);
  } catch (err) {
    if (err instanceof FfmpegUnavailableError) {
      return done({ skipReason: 'ffmpeg-unavailable', message: err.message });
    }
    throw err;
  }

  if (opts.dryRun) {
    const gif = readGifInfo(await readFile(source.absPath), 1);
    const dims = gif ? videoDimensions(gif.width, gif.height, opts.optimize) : null;
    return done({
      status: 'planned',
      video:
        dims && gif
          ? videoInfo({ ...dims, sourceWidth: gif.width, sourceHeight: gif.height }, null)
          : undefined,
    });
  }

  try {
    const result = await convertGifToVideo(source.absPath, {
      format,
      crf: v.crf,
      background: v.background,
      maxWidth: opts.optimize.maxWidth,
      maxHeight: opts.optimize.maxHeight,
      ffmpegPath: v.ffmpegPath,
    });

    if (result.bytes.length >= inputStat.size) {
      manifest.entries[manifestKey] = {
        params,
        result: 'larger-than-input',
        inputMtimeMs: inputStat.mtimeMs,
        inputSize: inputStat.size,
      };
      await unlink(outPath).catch(() => {});
      if (posterPath) await unlink(posterPath).catch(() => {});
      return done({
        skipReason: 'larger-than-input',
        message: `Video (${result.bytes.length} B) was not smaller than the GIF (${inputStat.size} B); kept original.`,
      });
    }

    let posterBytes: number | null = null;
    if (posterPath) {
      const poster = await optimizeImage(result.posterPng, 'image/png', {
        toFormat: 'webp',
        quality: opts.optimize.quality,
        encoder: opts.optimize.encoder,
        stripMetadata: true,
      });
      await writeAtomic(posterPath, poster.bytes);
      posterBytes = poster.bytes.length;
    }
    await writeAtomic(outPath, result.bytes);
    const dims = {
      width: result.width,
      height: result.height,
      sourceWidth: result.sourceWidth,
      sourceHeight: result.sourceHeight,
    };
    manifest.entries[manifestKey] = {
      params,
      result: 'written',
      inputMtimeMs: inputStat.mtimeMs,
      inputSize: inputStat.size,
      video: { ...dims, poster: posterPath ? posterKey : null, posterBytes },
    };
    return done({
      ...withSizes({}, inputStat.size, result.bytes.length),
      status: 'written',
      video: videoInfo(dims, posterBytes),
      appliedSteps: [
        `ffmpeg(${result.codec},crf=${v.crf ?? DEFAULT_VIDEO_CRF[format]})`,
        ...(result.width !== result.sourceWidth || result.height !== result.sourceHeight
          ? [`size(${result.sourceWidth}x${result.sourceHeight}→${result.width}x${result.height})`]
          : []),
        ...(posterPath ? ['poster(webp)'] : []),
      ],
    });
  } catch (err) {
    if (err instanceof FfmpegUnavailableError) {
      return done({ skipReason: 'ffmpeg-unavailable', message: err.message });
    }
    return done({
      status: 'failed',
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

async function processOne(
  source: SourceFile,
  outRoot: string,
  opts: LocalBatchOptions,
  params: string,
  manifest: Manifest,
): Promise<LocalFileResult> {
  const startedAt = Date.now();
  const inputStat = await stat(source.absPath);
  const sourceFormat = extensionToFormat(extname(source.absPath).toLowerCase());
  const targetFormat = opts.optimize.toFormat ?? sourceFormat;
  const outRel = localOutputRelativePath(source.relativePath, sourceFormat, opts.optimize.toFormat);
  const outPath = join(outRoot, outRel);
  const manifestKey = outRel.split(sep).join('/');

  const base: LocalFileResult = {
    input: source.absPath,
    output: outPath,
    relativePath: source.relativePath,
    status: 'skipped',
    bytesBefore: inputStat.size,
    bytesAfter: null,
    savedBytes: null,
    savedRatio: null,
    format: targetFormat,
    durationMs: 0,
  };
  const done = (patch: Partial<LocalFileResult>): LocalFileResult => ({
    ...base,
    ...patch,
    durationMs: Date.now() - startedAt,
  });

  if (source.mimeType === null) {
    return done({
      skipReason: 'unsupported-format',
      message: `Unsupported image format: ${extname(source.absPath).slice(1).toLowerCase()}`,
      format: undefined,
    });
  }

  if (resolve(outPath) === resolve(source.absPath)) {
    // Only reachable when a file inside --out is named as an input and no
    // conversion is requested. Never let a run overwrite its own source.
    return done({
      status: 'failed',
      message: 'Output path is the input file; refusing to overwrite the source.',
    });
  }

  const entry = manifest.entries[manifestKey];

  if (!opts.force) {
    const outStat = await stat(outPath).catch(() => null);
    const sameParams = !entry || entry.params === params;
    if (outStat?.isFile() && outStat.mtimeMs >= inputStat.mtimeMs && sameParams) {
      return done(withSizes({ skipReason: 'up-to-date' }, inputStat.size, outStat.size));
    }
    if (
      entry?.result === 'larger-than-input' &&
      entry.params === params &&
      entry.inputMtimeMs === inputStat.mtimeMs &&
      entry.inputSize === inputStat.size
    ) {
      return done({
        skipReason: 'larger-than-input',
        message: 'Optimized output was not smaller than the input (cached result); kept original.',
      });
    }
  }

  if (opts.dryRun) {
    return done({ status: 'planned' });
  }

  try {
    const bytes = await readFile(source.absPath);
    const result = await optimizeImage(bytes, source.mimeType, opts.optimize);

    if (result.bytes.length >= bytes.length) {
      manifest.entries[manifestKey] = {
        params,
        result: 'larger-than-input',
        inputMtimeMs: inputStat.mtimeMs,
        inputSize: inputStat.size,
      };
      // Remove a stale output from an earlier run so consumers fall back to
      // the original instead of serving something made with other options.
      await unlink(outPath).catch(() => {});
      return done({
        skipReason: 'larger-than-input',
        message: `Optimized output (${result.bytes.length} B) was not smaller than the input (${bytes.length} B); kept original.`,
        format: result.after.format,
        appliedSteps: result.appliedSteps,
        finalQuality: result.finalQuality,
      });
    }

    await writeAtomic(outPath, result.bytes);
    manifest.entries[manifestKey] = {
      params,
      result: 'written',
      inputMtimeMs: inputStat.mtimeMs,
      inputSize: inputStat.size,
    };
    return done({
      ...withSizes({}, bytes.length, result.bytes.length),
      status: 'written',
      format: result.after.format,
      appliedSteps: result.appliedSteps,
      finalQuality: result.finalQuality,
    });
  } catch (err) {
    if (err instanceof AnimatedImageError) {
      return done({ skipReason: 'animated', message: err.message });
    }
    if (err instanceof UnsupportedFormatError) {
      return done({ skipReason: 'unsupported-format', message: err.message });
    }
    return done({
      status: 'failed',
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

function withSizes(
  patch: Partial<LocalFileResult>,
  before: number,
  after: number,
): Partial<LocalFileResult> {
  const saved = before - after;
  return {
    ...patch,
    bytesBefore: before,
    bytesAfter: after,
    savedBytes: saved,
    savedRatio: before > 0 ? saved / before : 0,
  };
}

/**
 * Expand the inputs into a flat, sorted list of source files. Directories are
 * walked recursively; files keep their path relative to the directory given.
 * A file named directly uses its basename. The output root is never walked,
 * so `--out` may live inside an input folder without re-processing outputs.
 */
async function collectSources(
  inputs: string[],
  outRoot: string,
): Promise<{ sources: SourceFile[]; ignored: number }> {
  const sources: SourceFile[] = [];
  let ignored = 0;
  const seen = new Set<string>();

  const consider = (absPath: string, relativePath: string): void => {
    if (seen.has(absPath)) return;
    seen.add(absPath);
    const ext = extname(absPath).toLowerCase();
    const mimeType = OPTIMIZABLE_EXTENSIONS[ext];
    if (mimeType) {
      sources.push({ absPath, relativePath, mimeType });
    } else if (UNSUPPORTED_IMAGE_EXTENSIONS.has(ext)) {
      sources.push({ absPath, relativePath, mimeType: null });
    } else {
      ignored++;
    }
  };

  for (const input of inputs) {
    const absInput = resolve(input);
    const info = await stat(absInput).catch(() => null);
    if (!info) {
      throw new LocalBatchUsageError(`Input not found: ${input}`);
    }
    if (info.isDirectory()) {
      if (absInput === outRoot) {
        throw new LocalBatchUsageError(
          `--out must not be the same folder as an --input folder (${input}); outputs would sit next to their sources.`,
        );
      }
      const files = await walk(absInput, outRoot);
      for (const file of files) consider(file, relative(absInput, file));
    } else if (info.isFile()) {
      consider(absInput, basename(absInput));
    }
  }

  sources.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return { sources, ignored };
}

async function walk(dir: string, outRoot: string): Promise<string[]> {
  const files: string[] = [];
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (full === outRoot) continue;
    if (entry.isDirectory()) {
      files.push(...(await walk(full, outRoot)));
    } else if (entry.isFile()) {
      files.push(full);
    } else if (entry.isSymbolicLink()) {
      // Follow links to files; don't follow links to directories (loops).
      const target = await stat(full).catch(() => null);
      if (target?.isFile()) files.push(full);
    }
  }
  return files;
}

/**
 * Run `worker` over `items` with at most `concurrency` in flight. Kept local
 * (rather than importing src/engine/concurrency.ts) so this file stays inside
 * src/engine/image, the tree the published engine package is built from.
 */
async function forEachConcurrent<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      await worker(items[index], index);
    }
  });
  await Promise.all(workers);
}

async function writeAtomic(path: string, bytes: Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(tmp, bytes);
  await rename(tmp, path);
}

async function readManifest(outRoot: string): Promise<Manifest> {
  try {
    const raw = JSON.parse(await readFile(join(outRoot, LOCAL_MANIFEST_FILENAME), 'utf-8'));
    if (raw && raw.version === 1 && raw.entries && typeof raw.entries === 'object') {
      return raw as Manifest;
    }
  } catch {
    // Missing or unreadable manifest: start fresh.
  }
  return { version: 1, entries: {} };
}

async function writeManifest(outRoot: string, manifest: Manifest): Promise<void> {
  const sorted: Manifest = {
    version: 1,
    entries: Object.fromEntries(
      Object.entries(manifest.entries).sort(([a], [b]) => a.localeCompare(b)),
    ),
  };
  await writeAtomic(
    join(outRoot, LOCAL_MANIFEST_FILENAME),
    Buffer.from(`${JSON.stringify(sorted, null, 2)}\n`),
  );
}
