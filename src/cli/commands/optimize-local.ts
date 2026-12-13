/**
 * `localpress optimize --input <paths...> --out <dir>` — local-files mode.
 *
 * Runs the image engine over files and folders on disk and writes the results
 * into a mirrored output folder. It never loads the site config, never needs
 * `localpress init`, and never makes a network call, so a static-site build
 * (e.g. a Gatsby/Next prebuild step) can call the prebuilt binary directly.
 *
 * The heavy lifting lives in `src/engine/image/local-batch.ts`; this file
 * validates flags, preloads sharp, and prints the report.
 */

import type { Command } from 'commander';
import {
  resolveEncoderAfterPreflight,
  selectPreflightFormats,
} from '../../engine/image/encoder-preflight.ts';
import { preflightJsquashEncoder } from '../../engine/image/jsquash.ts';
import {
  LocalBatchUsageError,
  type LocalFileResult,
  type LocalGifVideoOptions,
  optimizeLocalFiles,
} from '../../engine/image/local-batch.ts';
import type { ImageFormat, OptimizeOptions } from '../../engine/image/types.ts';
import { FfmpegUnavailableError, type VideoFormat, probeFfmpeg } from '../../engine/image/video.ts';
import { ExitCode } from '../../types.ts';
import { resolveConcurrency } from '../utils/concurrency.ts';
import { error, info, printJson, warn } from '../utils/output.ts';
import { dryRunPayload, resolveDryRun } from '../utils/run-mode.ts';

/** Target formats accepted by `--to` in local-files mode. */
const LOCAL_TARGET_FORMATS: readonly ImageFormat[] = ['webp', 'avif', 'jpeg', 'png'];

/**
 * WordPress-only `optimize` options that make no sense without a site. Passing
 * one together with `--input` is a usage error rather than a silent no-op.
 */
const WP_ONLY_OPTIONS: Array<[key: string, flag: string]> = [
  ['all', '--all'],
  ['unoptimized', '--unoptimized'],
  ['largerThan', '--larger-than'],
  ['keepOriginal', '--keep-original'],
  ['preview', '--preview'],
  ['previewPort', '--preview-port'],
  ['regenerateThumbnails', '--regenerate-thumbnails'],
  ['profile', '--profile'],
];

/** Video formats accepted by `--gif-to-video`. */
const VIDEO_FORMATS: readonly VideoFormat[] = ['mp4', 'webm'];

/**
 * The first local-files-only flag set on a WordPress-mode run (so it can be
 * rejected instead of ignored), or `null`.
 */
export function localOnlyFlagUsed(
  options: Record<string, unknown>,
  cmd: Pick<Command, 'getOptionValueSource'>,
): string | null {
  if (options.gifToVideo !== undefined) return '--gif-to-video';
  if (options.videoCrf !== undefined) return '--video-crf';
  if (options.videoBackground !== undefined) return '--video-background';
  if (cmd.getOptionValueSource('videoPoster') === 'cli') return '--no-video-poster';
  return null;
}

/** Whether the parsed `optimize` options select local-files mode. */
export function isLocalFilesMode(options: Record<string, unknown>): boolean {
  return options.input !== undefined || options.out !== undefined;
}

export async function runLocalOptimize(
  idStrs: string[],
  // biome-ignore lint/suspicious/noExplicitAny: commander options bag
  options: Record<string, any>,
  cmd: Command,
  // biome-ignore lint/suspicious/noExplicitAny: commander options bag
  parentOpts: Record<string, any>,
): Promise<void> {
  const inputs: string[] = options.input ?? [];
  if (inputs.length === 0 || !options.out) {
    error(
      'Local-files mode needs both --input and --out.\n' +
        'Example: localpress optimize --input ./uploads --out ./.webp-cache --to webp',
    );
    process.exit(ExitCode.InvalidUsage);
  }
  if (idStrs.length > 0) {
    error('Attachment IDs cannot be combined with --input; local-files mode reads from disk.');
    process.exit(ExitCode.InvalidUsage);
  }
  for (const [key, flag] of WP_ONLY_OPTIONS) {
    if (options[key] !== undefined && options[key] !== false) {
      error(`${flag} is a WordPress option and can't be used with --input.`);
      process.exit(ExitCode.InvalidUsage);
    }
  }
  if (cmd.getOptionValueSource('replaceInPlace') === 'cli') {
    error("--no-replace-in-place is a WordPress option and can't be used with --input.");
    process.exit(ExitCode.InvalidUsage);
  }
  if (options.to !== undefined && !LOCAL_TARGET_FORMATS.includes(options.to)) {
    error(`Invalid --to "${options.to}". Must be one of: ${LOCAL_TARGET_FORMATS.join(', ')}.`);
    process.exit(ExitCode.InvalidUsage);
  }
  if (options.mode !== undefined && options.mode !== 'lossy' && options.mode !== 'lossless') {
    error(`Invalid --mode "${options.mode}". Must be "lossy" or "lossless".`);
    process.exit(ExitCode.InvalidUsage);
  }
  if (options.encoder !== 'sharp' && options.encoder !== 'jsquash') {
    error(`Invalid --encoder "${options.encoder}". Must be "sharp" or "jsquash".`);
    process.exit(ExitCode.InvalidUsage);
  }
  if (options.targetSize && options.quality) {
    error('--target-size and --quality are mutually exclusive. Use one or the other.');
    process.exit(ExitCode.InvalidUsage);
  }

  let gifToVideo: LocalGifVideoOptions | undefined;
  if (options.gifToVideo !== undefined) {
    const format = options.gifToVideo === true ? 'mp4' : String(options.gifToVideo).toLowerCase();
    if (!VIDEO_FORMATS.includes(format as VideoFormat)) {
      error(
        `Invalid --gif-to-video "${options.gifToVideo}". Must be one of: ${VIDEO_FORMATS.join(', ')}.`,
      );
      process.exit(ExitCode.InvalidUsage);
    }
    const maxCrf = format === 'mp4' ? 51 : 63;
    if (options.videoCrf !== undefined && (options.videoCrf < 0 || options.videoCrf > maxCrf)) {
      error(`Invalid --video-crf ${options.videoCrf}. Must be 0-${maxCrf} for ${format}.`);
      process.exit(ExitCode.InvalidUsage);
    }
    if (
      options.videoBackground !== undefined &&
      !/^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.test(options.videoBackground)
    ) {
      error(
        `Invalid --video-background "${options.videoBackground}". Use a hex colour like #ffffff.`,
      );
      process.exit(ExitCode.InvalidUsage);
    }
    gifToVideo = {
      format: format as VideoFormat,
      crf: options.videoCrf,
      background: options.videoBackground,
      poster: options.videoPoster !== false,
    };
  } else {
    const stray = localOnlyFlagUsed(options, cmd);
    if (stray) {
      error(`${stray} needs --gif-to-video.`);
      process.exit(ExitCode.InvalidUsage);
    }
  }

  // Local mode writes only into --out and never touches the inputs, so it
  // executes by default (a build step shouldn't need --apply); an explicit
  // --dry-run still previews without encoding or writing.
  const isDryRun = resolveDryRun(parentOpts, false);

  const optimizeOpts: OptimizeOptions = {
    toFormat: options.to as ImageFormat | undefined,
    mode: options.mode,
    quality: options.quality,
    maxWidth: options.maxWidth,
    maxHeight: options.maxHeight,
    stripMetadata:
      cmd.getOptionValueSource('stripMetadata') === 'cli' ? options.stripMetadata : true,
    encoder: options.encoder,
    targetSizeBytes: options.targetSize,
  };

  if (!isDryRun) {
    try {
      const { loadSharpWithPrompt } = await import('../utils/sharp-install.ts');
      await loadSharpWithPrompt({
        autoYes: Boolean(parentOpts.yes),
        noPrompt: Boolean(parentOpts.json) || Boolean(parentOpts.quiet) || !process.stdin.isTTY,
      });
    } catch (err) {
      error(err instanceof Error ? err.message : String(err));
      process.exit(ExitCode.GenericError);
    }

    // Fail fast when GIF → video was asked for and ffmpeg can't do it, rather
    // than finishing a build with every animated GIF skipped.
    if (gifToVideo) {
      try {
        const ffmpeg = await probeFfmpeg();
        const ok = gifToVideo.format === 'webm' ? ffmpeg.encoders.vp9 : ffmpeg.encoders.h264;
        if (!ok) {
          throw new FfmpegUnavailableError(
            'missing-encoder',
            `ffmpeg at ${ffmpeg.path} (${ffmpeg.version}) has no ${gifToVideo.format === 'webm' ? 'libvpx-vp9' : 'libx264'} encoder.`,
          );
        }
      } catch (err) {
        error(err instanceof Error ? err.message : String(err));
        process.exit(ExitCode.GenericError);
      }
    }

    if (optimizeOpts.encoder === 'jsquash') {
      const preflightFormats = selectPreflightFormats(optimizeOpts);
      if (preflightFormats.length > 0) {
        const preflight = await preflightJsquashEncoder(preflightFormats);
        const decision = resolveEncoderAfterPreflight({
          preflightOk: preflight.ok,
          strict: Boolean(parentOpts.strict),
        });
        if (decision.action === 'abort') {
          error(
            `jSquash encoder pre-flight failed for '${preflight.firstError?.format}': ${preflight.firstError?.error}\n--strict disallows falling back to sharp. Retry with --encoder sharp, or fix the codec install.`,
          );
          process.exit(ExitCode.GenericError);
        }
        if (decision.action === 'fallback') {
          warn(
            `⚠ jSquash encoder unavailable ('${preflight.firstError?.format}': ${preflight.firstError?.error}) — falling back to sharp.`,
          );
          optimizeOpts.encoder = 'sharp';
        }
      }
    }
  }

  // No site config here, so concurrency comes from --concurrency or the CPU count.
  const { effective: concurrency } = resolveConcurrency(parentOpts.concurrency, undefined);

  let report: Awaited<ReturnType<typeof optimizeLocalFiles>>;
  try {
    report = await optimizeLocalFiles({
      inputs,
      out: options.out,
      optimize: optimizeOpts,
      gifToVideo,
      force: Boolean(options.force),
      dryRun: isDryRun,
      concurrency,
      onResult: printResultLine,
    });
  } catch (err) {
    if (err instanceof LocalBatchUsageError) {
      error(err.message);
      process.exit(ExitCode.InvalidUsage);
    }
    throw err;
  }

  const { totals } = report;

  if (isDryRun) {
    const planned = report.results.filter((r) => r.status === 'planned');
    info(
      `\n  Dry-run: would write ${planned.length} file(s) to ${report.out}; ${totals.skipped} skipped.`,
    );
    if (parentOpts.json) {
      printJson(
        dryRunPayload(
          {
            operation: 'optimize.local',
            count: planned.length,
            items: planned.map((r) => ({ input: r.input, output: r.output })),
          },
          { mode: 'local', ...report },
        ),
      );
    }
    return;
  }

  if (parentOpts.json) {
    printJson({ mode: 'local', ...report });
  } else {
    const ignoredNote = totals.ignored > 0 ? `, ${totals.ignored} non-image file(s) ignored` : '';
    info(
      `\n  Done: ${totals.written} written, ${totals.skipped} skipped, ${totals.failed} failed${ignoredNote}.`,
    );
    if (totals.written > 0) {
      info(
        `  ${formatBytes(totals.bytesBefore)} → ${formatBytes(totals.bytesAfter)} (saved ${formatBytes(totals.savedBytes)})`,
      );
    }
  }

  if (totals.failed > 0) {
    process.exit(ExitCode.GenericError);
  }
}

function printResultLine(r: LocalFileResult): void {
  switch (r.status) {
    case 'written': {
      const pct = r.savedRatio !== null ? `${(r.savedRatio * 100).toFixed(1)}%` : '';
      const video = r.video ? ` as ${r.video.format} ${r.video.width}×${r.video.height}` : '';
      info(
        `  ✓ ${r.relativePath}: ${formatBytes(r.bytesBefore)} → ${formatBytes(r.bytesAfter ?? 0)}${video} (-${pct})`,
      );
      break;
    }
    case 'planned':
      info(`  • ${r.relativePath} → ${r.output}`);
      break;
    case 'skipped':
      if (r.skipReason === 'up-to-date') {
        info(`  = ${r.relativePath} (up to date)`);
      } else {
        info(`  ↷ ${r.relativePath} skipped (${r.skipReason}): ${r.message ?? ''}`);
      }
      break;
    case 'failed':
      error(`  ✗ ${r.relativePath}: ${r.message ?? 'unknown error'}`);
      break;
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
