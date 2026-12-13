/**
 * `localpress optimize <ids|--all|--unoptimized>` — the marquee v0.1 command.
 *
 * Behavior decisions (locked in conversation):
 *   - Bulk operations (--all, --unoptimized) are SAFE BY DEFAULT (dry-run).
 *     User must pass --apply to execute.
 *   - Explicit IDs (e.g. `optimize 123 124 125`) execute immediately —
 *     the user said which IDs, so they meant it.
 *   - Replace-in-place is the DEFAULT. Falls back to new-attachment +
 *     references report if WP-CLI / Enable Media Replace plugin aren't
 *     available, unless --strict is set.
 */

import { createHash } from 'node:crypto';
import type { Command } from 'commander';
import { AdapterResolver } from '../../adapters/resolver.ts';
import type { MediaItem } from '../../adapters/types.ts';
import { CapabilityUnavailableError } from '../../adapters/types.ts';
import {
  captureSnapshot,
  closeHistorySession,
  openHistorySession,
  openSnapshotStore,
  resolveHistoryConfig,
} from '../../engine/history/index.ts';
import {
  resolveEncoderAfterPreflight,
  selectPreflightFormats,
} from '../../engine/image/encoder-preflight.ts';
import { preflightJsquashEncoder } from '../../engine/image/jsquash.ts';
import { formatToMime, mimeToExtension } from '../../engine/image/mime.ts';
import {
  AnimatedImageError,
  UnsupportedFormatError,
  optimizeImage,
} from '../../engine/image/optimize.ts';
import type { ImageFormat, OptimizeOptions } from '../../engine/image/types.ts';
import { downloadToBuffer, isImageContentType } from '../../engine/network/download.ts';
import type { ProcessingHistoryRecord } from '../../engine/state/db.ts';
import { OPTIMIZE_OPERATIONS, SiteDb } from '../../engine/state/db.ts';
import { parseIntOption, parsePositiveIntOption } from '../utils/args.ts';
import { forEachConcurrent, resolveConcurrency, sortResultsById } from '../utils/concurrency.ts';
import { getConfigDir, getSiteDbPath, loadConfig, resolveActiveSite } from '../utils/config.ts';
import { parseAttachmentId, parseAttachmentIds } from '../utils/ids.ts';
import { error, info, printJson, warn } from '../utils/output.ts';
import { dryRunPayload, resolveDryRun } from '../utils/run-mode.ts';
import { getCachedClassification } from './classify.ts';
import { isLocalFilesMode, localOnlyFlagUsed, runLocalOptimize } from './optimize-local.ts';
export { mimeToExtension };

/** Source MIME types the optimize pipeline can safely handle. Anything else
 * (e.g. image/svg+xml) is skipped so it can't be rasterized in place. */
export const OPTIMIZABLE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/avif',
  'image/gif',
]);

/** Whether a source MIME type is safe to run through the optimize pipeline. */
export function isOptimizableMime(mimeType: string | null | undefined): boolean {
  return OPTIMIZABLE_MIME_TYPES.has(mimeType ?? '');
}

interface OptimizeResultRecord {
  id: number;
  filename: string;
  bytesBefore: number;
  bytesAfter: number;
  savedBytes: number;
  savedRatio: number;
  resultWpId: number | null;
  durationMs: number;
  appliedSteps: string[];
  finalQuality?: number;
  rewrittenUrls?: number;
}

export function registerOptimizeCommand(program: Command): void {
  program
    .command('optimize [ids...]')
    .description(
      'Compress (and optionally convert) media. Use IDs, --all, or --unoptimized — or --input/--out to optimize local files with no WordPress site.',
    )
    .option(
      '--input <paths...>',
      'local-files mode: files or folders to optimize from disk (no site, no network; needs --out)',
    )
    .option(
      '--out <dir>',
      'local-files mode: output folder; mirrors the input tree, writing foo.png → foo.png.webp',
    )
    .option(
      '--gif-to-video [format]',
      'local-files mode: turn animated GIFs into a muted looping video, mp4 (H.264, default) or webm (VP9); needs ffmpeg',
    )
    .option(
      '--video-crf <n>',
      'local-files mode: video quality, lower = better and larger (default 23 for mp4, 31 for webm)',
      parseIntOption('--video-crf'),
    )
    .option(
      '--video-background <color>',
      'local-files mode: colour GIF transparency is flattened onto in the video (default #ffffff)',
    )
    .option(
      '--no-video-poster',
      'local-files mode: skip the first-frame poster (foo.gif.poster.webp)',
    )
    .option('--all', 'process every attachment in the library (dry-run unless --apply)')
    .option(
      '--unoptimized',
      "process only attachments localpress hasn't seen yet (dry-run unless --apply)",
    )
    .option(
      '--larger-than <bytes>',
      'only attachments larger than this (works with --all)',
      parseIntOption('--larger-than'),
    )
    .option(
      '--to <format>',
      'convert during optimization: webp, avif, jpeg, or png (defaults to source format)',
    )
    .option(
      '--mode <mode>',
      'compression mode: lossy or lossless (default: lossy for jpeg/webp/avif, lossless for png)',
    )
    .option('--quality <n>', '0-100 quality value (codec-specific)', parseIntOption('--quality'))
    .option(
      '--target-size <size>',
      'binary-search quality to hit this output size (e.g. 100kb, 1mb). Applies to jpeg/webp/avif.',
      (v) => parseTargetSize(v),
    )
    .option(
      '--no-replace-in-place',
      'always upload as a new attachment, never attempt true replacement',
    )
    .option('--keep-original', 'do not replace; save the optimized copy as a separate attachment')
    .option(
      '--encoder <backend>',
      'encoder: sharp (default) or jsquash (WASM codecs, better PNG via OxiPNG)',
      'sharp',
    )
    .option(
      '--max-width <n>',
      'resize: maximum width in pixels (aspect preserved)',
      parsePositiveIntOption('--max-width'),
    )
    .option(
      '--max-height <n>',
      'resize: maximum height in pixels (aspect preserved)',
      parsePositiveIntOption('--max-height'),
    )
    .option('--strip-metadata', 'strip EXIF/metadata from the output (default: true)')
    .option('--no-strip-metadata', 'keep EXIF/metadata in the output')
    .option('--preview', 'open a browser preview to adjust settings before applying')
    .option(
      '--preview-port <port>',
      'port for the preview server (default: auto)',
      parseIntOption('--preview-port'),
    )
    .option(
      '--regenerate-thumbnails',
      'regenerate WordPress thumbnails after replace-in-place (slower)',
    )
    .option('--profile <name>', 'use a named optimization profile (from localpress config)')
    .option(
      '--force',
      'bypass the idempotency skip and re-process even if the output is already up to date',
    )
    .addHelpText(
      'after',
      `
Local files (no WordPress site, no network):
  $ localpress optimize --input ./uploads --out ./.webp-cache --to webp --quality 85 --json
  Mirrors ./uploads under ./.webp-cache, appending the new extension (blog/a.png →
  blog/a.png.webp). Skips outputs newer than their input (--force redoes them), and
  reports — without failing — animated GIFs to a still format, SVGs, and results that
  would be larger than the original (the original is kept, nothing is written).

  $ localpress optimize --input ./uploads --out ./.webp-cache --to webp --gif-to-video
  Same, but animated GIFs become muted looping H.264 MP4s (loop.gif → loop.gif.mp4)
  with a first-frame poster (loop.gif.poster.webp); stills still go to WebP. Needs
  the ffmpeg binary (brew install ffmpeg / apt-get install ffmpeg). --json results
  carry video.width, video.height and video.poster for swapping <img> to <video>.
`,
    )
    .action(async (idStrs: string[], options, cmd: Command) => {
      const parentOpts = program.opts();

      // Local-files mode: never load the site config or touch the network.
      if (isLocalFilesMode(options)) {
        await runLocalOptimize(idStrs, options, cmd, parentOpts);
        return;
      }
      const localOnly = localOnlyFlagUsed(options, cmd);
      if (localOnly) {
        error(`${localOnly} only works in local-files mode (--input … --out …).`);
        process.exit(2);
      }

      const config = await loadConfig();
      const site = resolveActiveSite(config, parentOpts.site);
      const resolver = new AdapterResolver(site);
      const adapter = resolver.resolve('list');

      // Resolve named profile (if --profile is passed).
      let profileQuality: number | undefined;
      let profileFormat: ImageFormat | undefined;
      let profileMaxWidth: number | undefined;
      let profileMaxHeight: number | undefined;
      let profileEncoder: 'sharp' | 'jsquash' | undefined;
      let profileStripMetadata: boolean | undefined;

      if (options.profile) {
        const profile = config.profiles?.[options.profile];
        if (!profile) {
          error(
            `Profile '${options.profile}' not found. Available profiles: ${Object.keys(config.profiles ?? {}).join(', ') || '(none)'}.\n` +
              `Create one with: localpress config set-profile ${options.profile} --quality 75 --format webp`,
          );
          process.exit(3);
        }
        profileQuality = profile.quality;
        profileFormat = profile.format as ImageFormat | undefined;
        profileMaxWidth = profile.maxWidth;
        profileMaxHeight = profile.maxHeight;
        profileEncoder = profile.encoder;
        profileStripMetadata = profile.stripMetadata;
      }

      const hasExplicitIds = idStrs.length > 0;
      const isBulk = options.all || options.unoptimized;

      if (!hasExplicitIds && !isBulk) {
        error(
          'Specify attachment IDs, or use --all / --unoptimized for bulk operations.\n' +
            'Example: localpress optimize 123 124 125\n' +
            'Example: localpress optimize --unoptimized --apply',
        );
        process.exit(2);
      }

      if (options.mode !== undefined && options.mode !== 'lossy' && options.mode !== 'lossless') {
        error(`Invalid --mode "${options.mode}". Must be "lossy" or "lossless".`);
        process.exit(2);
      }

      // Preload sharp (with auto-install prompt if missing).
      try {
        const { loadSharpWithPrompt } = await import('../utils/sharp-install.ts');
        await loadSharpWithPrompt({
          autoYes: Boolean(parentOpts.yes),
          noPrompt: Boolean(parentOpts.json) || Boolean(parentOpts.quiet),
        });
      } catch (err) {
        error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }

      // --preview: open a browser-based preview for a single attachment.
      if (options.preview) {
        if (!hasExplicitIds || idStrs.length !== 1) {
          error(
            '--preview requires exactly one attachment ID.\nExample: localpress optimize 123 --preview',
          );
          process.exit(2);
        }
        const id = parseAttachmentId(idStrs[0]);
        if (id === null) {
          error('Invalid attachment ID.');
          process.exit(2);
        }

        const getAdapter = resolver.resolve('get');
        info(`  Fetching attachment #${id}...`);
        const item = await getAdapter.getMedia(id);

        const { bytes: sourceBytes } = await downloadToBuffer(item.url, {
          expectedContentType: isImageContentType,
        });

        const { startPreviewServer } = await import('../../engine/preview/server.ts');
        const { buildOptimizeHtml } = await import('../../engine/preview/ui-optimize.ts');
        type ProcessResult = import('../../engine/preview/server.ts').ProcessResult;
        type ApplyResult = import('../../engine/preview/server.ts').ApplyResult;

        info(`  Starting preview for #${id} (${item.filename})...`);

        // Pass available profiles to the browser UI.
        const profiles = config.profiles
          ? Object.entries(config.profiles).map(([name, p]) => ({
              name,
              quality: p.quality,
              format: p.format,
              maxWidth: p.maxWidth,
              maxHeight: p.maxHeight,
              encoder: p.encoder,
              description: p.description,
            }))
          : [];
        let lastPreviewRun: { params: OptimizeOptions; durationMs: number } | null = null;

        const { applied, result } = await startPreviewServer({
          port: options.previewPort ?? 0,
          sourceBytes,
          filename: item.filename,
          mimeType: item.mimeType,
          width: item.width,
          height: item.height,
          wpId: id,
          mode: 'optimize',
          html: buildOptimizeHtml(),
          extraMeta: { profiles, activeProfile: options.profile ?? null },
          onProcess: async (params): Promise<ProcessResult> => {
            const startedAt = Date.now();
            const opts: OptimizeOptions = {
              toFormat:
                typeof params.toFormat === 'string' ? (params.toFormat as ImageFormat) : undefined,
              quality: typeof params.quality === 'number' ? params.quality : undefined,
              maxWidth: typeof params.maxWidth === 'number' ? params.maxWidth : undefined,
              maxHeight: typeof params.maxHeight === 'number' ? params.maxHeight : undefined,
              encoder: params.encoder === 'jsquash' ? 'jsquash' : 'sharp',
              stripMetadata: true,
            };
            const optResult = await optimizeImage(sourceBytes, item.mimeType, opts);
            lastPreviewRun = { params: opts, durationMs: Date.now() - startedAt };
            const mimeType =
              optResult.after.format === 'webp'
                ? 'image/webp'
                : optResult.after.format === 'avif'
                  ? 'image/avif'
                  : optResult.after.format === 'png'
                    ? 'image/png'
                    : 'image/jpeg';
            return {
              bytes: optResult.bytes,
              mimeType,
              stats: {
                before: optResult.before,
                after: optResult.after,
                savedBytes: optResult.savedBytes,
                savedRatio: optResult.savedRatio,
                appliedSteps: optResult.appliedSteps,
              },
            };
          },
          onApply: async (resultBytes, resultMimeType, lastStats): Promise<ApplyResult> => {
            if (!lastPreviewRun) {
              throw new Error('No successful optimization preview is available to apply.');
            }
            const db = SiteDb.init(getSiteDbPath(site.name));
            let resultWpId: number | null = null;
            let rewriteMessage = '';
            try {
              db.ensureSite(site.name, site.url);

              const sourceHash = createHash('sha256').update(sourceBytes).digest('hex');
              const resultHash = createHash('sha256').update(resultBytes).digest('hex');

              // Determine if the format changed.
              const formatChanged = resultMimeType && resultMimeType !== item.mimeType;
              const newExtension = formatChanged ? mimeToExtension(resultMimeType) : undefined;
              const replaceAdapter =
                !options.keepOriginal && options.replaceInPlace !== false
                  ? resolver.tryResolve('replace-in-place')
                  : null;
              const historyConfig = resolveHistoryConfig(config.history);
              const snapshotStore = openSnapshotStore(db, getConfigDir());
              const historySession =
                historyConfig.enabled && !options.keepOriginal
                  ? openHistorySession(snapshotStore, site.name, 'optimize', {
                      ...lastPreviewRun.params,
                      preview: true,
                    })
                  : null;

              if (historySession) {
                captureSnapshot(snapshotStore, {
                  siteName: site.name,
                  sessionId: historySession.id,
                  attachmentId: item.id,
                  operation: 'optimize',
                  sourceBytes,
                  beforeHash: sourceHash,
                  beforeMeta: {
                    filename: item.filename,
                    mimeType: item.mimeType,
                    altText: item.altText,
                    title: item.title,
                    caption: item.caption,
                    description: item.description,
                    width: item.width,
                    height: item.height,
                    sizeBytes: sourceBytes.length,
                  },
                });
              }

              if (replaceAdapter) {
                try {
                  const replaced = await replaceAdapter.replaceInPlace(id, resultBytes, {
                    regenerateThumbnails: Boolean(options.regenerateThumbnails),
                    newMimeType: formatChanged ? resultMimeType : undefined,
                    newExtension,
                  });
                  resultWpId = id;

                  const rewrite = replaced.formatChangeRewrite;
                  if (rewrite?.warning) {
                    warn(`    ⚠ ${rewrite.warning}`);
                    rewriteMessage = ` (⚠ ${rewrite.warning})`;
                  } else if (rewrite && rewrite.rewrittenUrls > 0) {
                    info(`    ✓ Rewrote ${rewrite.rewrittenUrls} post-content reference(s).`);
                    rewriteMessage = ` (rewrote ${rewrite.rewrittenUrls} reference(s))`;
                  }
                } catch (err) {
                  if (!(err instanceof CapabilityUnavailableError) || parentOpts.strict) {
                    throw err;
                  }
                }
              }

              if (resultWpId === null) {
                const uploadAdapter = resolver.resolve('upload');
                const ext = mimeToExtension(resultMimeType ?? item.mimeType) ?? '.jpg';
                const newFilename = item.filename.replace(/\.[^.]+$/, `-optimized${ext}`);
                const uploaded = await uploadAdapter.upload(resultBytes, {
                  filename: newFilename,
                  title: item.title,
                  altText: item.altText,
                });
                resultWpId = uploaded.id;
              }

              // Use the engine's computed dimensions rather than relying on a
              // second network read after WordPress has already been changed.
              const after = (lastStats?.after ?? undefined) as
                | { width?: number; height?: number }
                | undefined;

              recordSuccess(
                db,
                site.name,
                item,
                sourceHash,
                resultHash,
                resultMimeType ?? item.mimeType,
                lastPreviewRun.params,
                lastPreviewRun.durationMs,
                {
                  bytesBefore: sourceBytes.length,
                  bytesAfter: resultBytes.length,
                  resultWpId: resultWpId !== item.id ? resultWpId : null,
                  width: after?.width,
                  height: after?.height,
                },
              );

              if (historySession) {
                closeHistorySession(snapshotStore, historySession, {
                  maxSizeBytes: historyConfig.maxSizeBytes,
                });
              }
            } finally {
              db.close();
            }

            // Re-fetch the item from WordPress to get fresh metadata for the UI
            // (filename/mimeType/sizeBytes/url). Best-effort only — recordSuccess
            // above does not depend on this succeeding.
            let freshItem: import('../../engine/preview/server.ts').ApplyResult['freshItem'];
            try {
              const refreshed = await getAdapter.getMedia(resultWpId ?? id);
              freshItem = {
                filename: refreshed.filename,
                mimeType: refreshed.mimeType,
                sizeBytes: refreshed.sizeBytes,
                width: refreshed.width,
                height: refreshed.height,
                url: refreshed.url,
              };
            } catch {
              // Best effort — UI will show basic success without fresh metadata.
            }

            return {
              wpId: resultWpId,
              message: `Uploaded as #${resultWpId}${rewriteMessage}`,
              freshItem,
            };
          },
        });

        if (applied && result) {
          info(`  ✓ Applied: uploaded to WordPress as #${result.wpId}`);
        } else {
          info('  Preview cancelled.');
        }
        return;
      }

      // Determine if this is a dry-run.
      const isDryRun = resolveDryRun(parentOpts, isBulk);

      // Resolve target items.
      let items: MediaItem[] = [];

      if (hasExplicitIds) {
        const ids = parseAttachmentIds(idStrs);
        const getAdapter = resolver.resolve('get');
        for (const id of ids) {
          try {
            items.push(await getAdapter.getMedia(id));
          } catch (err) {
            error(
              `Failed to fetch attachment #${id}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      } else {
        // Bulk: fetch all media.
        let page = 1;
        while (true) {
          try {
            const batch = await adapter.listMedia({ perPage: 100, page });
            if (batch.length === 0) break;
            items = items.concat(batch);
            if (batch.length < 100) break;
            page++;
          } catch (err) {
            error(err instanceof Error ? err.message : String(err));
            process.exit(4);
            return;
          }
        }

        // Apply --larger-than filter.
        if (options.largerThan) {
          items = items.filter((item) => (item.sizeBytes ?? 0) >= options.largerThan);
        }

        // Apply --unoptimized filter. Only compression operations count as
        // "optimized" — a caption/classify/rename pass must not exclude an
        // image that has never actually been compressed.
        if (options.unoptimized) {
          try {
            const db = SiteDb.init(getSiteDbPath(site.name));
            const processed = db.listProcessedWpIds(site.name, OPTIMIZE_OPERATIONS);
            items = items.filter((item) => !processed.has(item.id));
            db.close();
          } catch {
            // DB doesn't exist yet — all items are unoptimized.
          }
        }

        // Only process image types the engine can safely re-encode. SVG and
        // other vector/unknown types are skipped rather than rasterized.
        items = items.filter((item) => OPTIMIZABLE_MIME_TYPES.has(item.mimeType ?? ''));
      }

      if (items.length === 0) {
        info('No items to optimize.');
        return;
      }

      // Dry-run mode: just report what would happen.
      if (isDryRun) {
        info(`Dry-run: would optimize ${items.length} item(s). Pass --apply to execute.\n`);
        for (const item of items.slice(0, 20)) {
          const size = item.sizeBytes ? formatBytes(item.sizeBytes) : '?';
          info(`  #${item.id}  ${item.filename}  ${size}`);
        }
        if (items.length > 20) {
          info(`  ... and ${items.length - 20} more`);
        }
        if (parentOpts.json) {
          const dryRunItems = items.map((i) => ({
            id: i.id,
            filename: i.filename,
            sizeBytes: i.sizeBytes,
          }));
          printJson(
            dryRunPayload(
              { operation: 'optimize', count: items.length, items: dryRunItems },
              { count: items.length, items: dryRunItems },
            ),
          );
        }
        return;
      }

      // Validate --target-size / --quality mutual exclusivity.
      if (options.targetSize && options.quality) {
        error('--target-size and --quality are mutually exclusive. Use one or the other.');
        process.exit(2);
      }

      // Build optimization options.
      // Priority: explicit CLI flags > profile values > built-in defaults.
      const optimizeOpts: OptimizeOptions = {
        toFormat: (options.to as ImageFormat | undefined) ?? profileFormat,
        mode: options.mode,
        quality: options.quality ?? profileQuality,
        maxWidth: options.maxWidth ?? profileMaxWidth,
        maxHeight: options.maxHeight ?? profileMaxHeight,
        stripMetadata:
          cmd.getOptionValueSource('stripMetadata') === 'cli'
            ? options.stripMetadata
            : (profileStripMetadata ?? true),
        encoder: options.encoder === 'jsquash' ? 'jsquash' : (profileEncoder ?? 'sharp'),
        targetSizeBytes: options.targetSize,
      };
      const { effective: concurrency } = resolveConcurrency(
        parentOpts.concurrency,
        config.defaults?.concurrency,
      );

      // Encoder pre-flight: confirm the jSquash WASM codec(s) this run would
      // need actually load and encode, once, before touching the DB or
      // WordPress. Without this, a codec that fails to load throws per-item,
      // mid-run (localpress#293).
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
            process.exit(1);
          }
          if (decision.action === 'fallback') {
            warn(
              `⚠ jSquash encoder unavailable ('${preflight.firstError?.format}': ${preflight.firstError?.error}) — falling back to sharp.`,
            );
            optimizeOpts.encoder = 'sharp';
          }
        }
      }

      // Open the site DB for recording processing history.
      const db = SiteDb.init(getSiteDbPath(site.name));
      db.ensureSite(site.name, site.url);

      // Time-machine: open a session for this command so each per-item snapshot
      // is grouped under one undoable unit.
      const historyConfig = resolveHistoryConfig(config.history);
      const snapshotStore = openSnapshotStore(db, getConfigDir());
      const replaceAdapter =
        !options.keepOriginal && options.replaceInPlace !== false
          ? resolver.tryResolve('replace-in-place')
          : null;
      const historySession =
        historyConfig.enabled && !options.keepOriginal
          ? openHistorySession(snapshotStore, site.name, 'optimize', {
              profile: options.profile,
              optimizeOpts,
              keepOriginal: options.keepOriginal ?? false,
            })
          : null;

      const results: OptimizeResultRecord[] = [];
      let failures = 0;

      await forEachConcurrent(items, concurrency, async (item) => {
        const startTime = Date.now();
        try {
          info(`  Processing #${item.id} (${item.filename})...`);

          // 1. Download the source image.
          info('    ↳ Downloading...');
          const { bytes: sourceBytes, sha256: sourceHash } = await downloadToBuffer(item.url, {
            expectedContentType: isImageContentType,
          });

          // Smart format default: if the user didn't pick a format (no --to,
          // no --profile format) and we have a cached `classify` result for
          // this attachment, route to a sensible default:
          //   screenshot / diagram → PNG (preserves crisp text edges)
          //   photo                → WebP (best photographic compression)
          //   illustration         → WebP (good for flat-color art too)
          // Explicit --to / profile values always win.
          // Computed before the idempotency check below since the resulting
          // params are part of what decides whether this run can be skipped.
          const perItemOpts: OptimizeOptions = { ...optimizeOpts };
          let smartDefaultClassification: string | null = null;
          if (!perItemOpts.toFormat) {
            const classification = getCachedClassification(db, site.name, item.id);
            if (classification === 'screenshot' || classification === 'diagram') {
              perItemOpts.toFormat = 'png';
              smartDefaultClassification = classification;
            } else if (classification === 'photo' || classification === 'illustration') {
              perItemOpts.toFormat = 'webp';
              smartDefaultClassification = classification;
            }
          }

          // Check idempotency: skip only if we've already produced this exact
          // output (same result bytes, same options). See shouldSkipOptimize.
          const lastProcessing = db.getLastProcessing(site.name, item.id, 'optimize');
          if (shouldSkipOptimize(lastProcessing, sourceHash, perItemOpts, Boolean(options.force))) {
            info('    ↳ Skipped (already optimized with these settings).');
            return;
          }

          if (smartDefaultClassification) {
            info(
              `    ↳ Smart default: ${perItemOpts.toFormat === 'png' ? 'PNG' : 'WebP'} (classified as ${smartDefaultClassification})`,
            );
          }

          // 2. Process through the image engine.
          info(`    ↳ Compressing${perItemOpts.toFormat ? ` → ${perItemOpts.toFormat}` : ''}...`);
          const result = await optimizeImage(sourceBytes, item.mimeType, perItemOpts);
          const resultHash = createHash('sha256').update(result.bytes).digest('hex');
          const durationMs = Date.now() - startTime;

          // Skip if the result is larger than the source, unless a real format
          // conversion was requested (via --to, a profile, or a smart default).
          const conversionRequested = Boolean(
            perItemOpts.toFormat && perItemOpts.toFormat !== result.before.format,
          );
          if (result.bytes.length >= sourceBytes.length && !conversionRequested) {
            info(
              `    ↳ Skipped (optimized size ${formatBytes(result.bytes.length)} ≥ original ${formatBytes(sourceBytes.length)}).`,
            );

            // Record as 'skipped' (not 'success') so --unoptimized won't
            // reselect it forever, but different options next time (e.g.
            // --to avif) still won't match this paramsJson and will re-run.
            recordSuccess(
              db,
              site.name,
              item,
              sourceHash,
              sourceHash,
              item.mimeType,
              perItemOpts,
              durationMs,
              {
                bytesBefore: sourceBytes.length,
                bytesAfter: sourceBytes.length,
                resultWpId: null,
              },
              'skipped',
            );
            return;
          }

          // 2.5. Capture pre-write snapshot for undo.
          if (historySession) {
            captureSnapshot(snapshotStore, {
              siteName: site.name,
              sessionId: historySession.id,
              attachmentId: item.id,
              operation: 'optimize',
              sourceBytes,
              beforeHash: sourceHash,
              beforeMeta: {
                filename: item.filename,
                mimeType: item.mimeType,
                altText: item.altText,
                title: item.title,
                caption: item.caption,
                description: item.description,
                width: item.width,
                height: item.height,
                sizeBytes: sourceBytes.length,
              },
            });
          }

          // 3. Upload the result.
          let resultWpId: number | null = null;
          let rewrittenUrls: number | undefined;
          const outputMime = formatToMime(result.after.format);

          if (replaceAdapter) {
            info('    ↳ Replacing in-place...');
            // Detect format change for metadata update.
            const formatChanged = outputMime !== item.mimeType;
            const newExt = formatChanged ? mimeToExtension(outputMime) : undefined;

            try {
              const replaced = await replaceAdapter.replaceInPlace(item.id, result.bytes, {
                regenerateThumbnails: Boolean(options.regenerateThumbnails),
                newMimeType: formatChanged ? outputMime : undefined,
                newExtension: newExt,
              });
              resultWpId = item.id;

              const rewrite = replaced.formatChangeRewrite;
              if (rewrite) {
                rewrittenUrls = rewrite.rewrittenUrls;
                if (rewrite.warning) {
                  warn(`    ⚠ ${rewrite.warning}`);
                } else if (rewrite.rewrittenUrls > 0) {
                  info(`    ✓ Rewrote ${rewrite.rewrittenUrls} post-content reference(s).`);
                }
              }
            } catch (err) {
              if (err instanceof CapabilityUnavailableError) {
                if (parentOpts.strict) throw err;
                // Fall through to new-attachment upload.
              } else {
                throw err;
              }
            }
          }

          if (resultWpId === null) {
            // Upload as new attachment (fallback or --keep-original).
            info('    ↳ Uploading as new attachment...');
            const uploadAdapter = resolver.resolve('upload');
            const ext = result.after.format ? `.${result.after.format}` : '';
            const newFilename = `${item.filename.replace(/\.[^.]+$/, '')}-optimized${ext}`;
            const uploaded = await uploadAdapter.upload(result.bytes, {
              filename: newFilename,
              title: item.title,
              altText: item.altText,
            });
            resultWpId = uploaded.id;

            if (!options.keepOriginal) {
              warn(
                `    ⚠ Uploaded as new attachment #${resultWpId} (in-place replacement not available).`,
              );
            }
          }

          const qualityNote = result.finalQuality !== undefined ? `, q=${result.finalQuality}` : '';
          const changeNote =
            result.savedBytes >= 0
              ? `${(result.savedRatio * 100).toFixed(1)}% reduction`
              : `grew by ${formatBytes(-result.savedBytes)} (+${Math.abs(result.savedRatio * 100).toFixed(1)}%)`;
          info(
            `    ✓ ${formatBytes(result.before.sizeBytes)} → ${formatBytes(result.after.sizeBytes)} ` +
              `(${changeNote}, ${durationMs}ms${qualityNote})`,
          );
          if (result.appliedSteps.length > 0) {
            info(`      Steps: ${result.appliedSteps.join(' → ')}`);
          }
          if (options.targetSize && result.after.sizeBytes > options.targetSize) {
            // Only claim "at q=1" when a quality search actually ran; PNG/GIF
            // (and lossless modes) don't have a quality knob to turn down.
            const detail =
              result.finalQuality !== undefined
                ? `smallest achievable is ${formatBytes(result.after.sizeBytes)} at q=1`
                : `target-size is not supported for ${result.after.format} — try --to webp`;
            warn(
              `    ⚠ Could not reach target size ${formatBytes(options.targetSize)}; ${detail}.`,
            );
          }

          // 4. Record in SQLite.
          recordSuccess(
            db,
            site.name,
            item,
            sourceHash,
            resultHash,
            outputMime,
            perItemOpts,
            durationMs,
            {
              bytesBefore: sourceBytes.length,
              bytesAfter: result.bytes.length,
              resultWpId: resultWpId !== item.id ? resultWpId : null,
              width: result.after.width,
              height: result.after.height,
            },
          );

          // 5. Mirror to WP post meta (best-effort).
          try {
            const metaAdapter = resolver.tryResolve('update-meta');
            if (metaAdapter) {
              await metaAdapter.updateMetadata(item.id, {
                // WP REST API doesn't support arbitrary meta keys directly,
                // but we can store optimization info in the description field
                // as a structured comment. Full post-meta mirror is v0.5.
              });
            }
          } catch {
            // Best-effort; don't fail the operation over a meta update.
          }

          results.push({
            id: item.id,
            filename: item.filename,
            bytesBefore: result.before.sizeBytes,
            bytesAfter: result.after.sizeBytes,
            savedBytes: result.savedBytes,
            savedRatio: result.savedRatio,
            resultWpId,
            durationMs,
            appliedSteps: result.appliedSteps,
            finalQuality: result.finalQuality,
            rewrittenUrls,
          });
        } catch (err) {
          // Animated-source and unsupported-format cases are deliberate skips,
          // not failures — never flatten an animation or rasterize a vector.
          if (err instanceof AnimatedImageError || err instanceof UnsupportedFormatError) {
            warn(`    ↳ Skipped #${item.id} (${item.filename}): ${err.message}`);
            return;
          }
          const message = err instanceof Error ? err.message : String(err);
          error(`    ✗ #${item.id}: ${message}`);
          failures++;

          // Record failure.
          db.upsertAttachment({
            siteName: site.name,
            wpId: item.id,
            sourceUrl: item.url,
            sourceHash: null,
            sizeBytes: item.sizeBytes ?? null,
            width: item.width ?? null,
            height: item.height ?? null,
            mimeType: item.mimeType,
            lastSeenAt: Date.now(),
          });
          db.recordProcessing({
            siteName: site.name,
            wpId: item.id,
            operation: 'optimize',
            paramsJson: JSON.stringify(optimizeOpts),
            sourceHash: null,
            resultHash: null,
            bytesBefore: item.sizeBytes ?? null,
            bytesAfter: null,
            resultWpId: null,
            ranAt: Date.now(),
            durationMs: Date.now() - startTime,
            status: 'failure',
            errorMessage: message,
          });
        }
      });
      sortResultsById(
        results,
        items.map((item) => item.id),
      );

      // Close the history session and auto-prune to the retention cap.
      if (historySession) {
        closeHistorySession(snapshotStore, historySession, {
          maxSizeBytes: historyConfig.maxSizeBytes,
        });
      }

      db.close();

      // Summary.
      if (parentOpts.json) {
        const totalSaved = results.reduce((sum, r) => sum + r.savedBytes, 0);
        printJson({
          processed: results.length,
          failures,
          totalSavedBytes: totalSaved,
          results,
        });
      } else if (results.length > 0) {
        const totalSaved = results.reduce((sum, r) => sum + r.savedBytes, 0);
        info(`\n  Done: ${results.length} optimized, ${failures} failed.`);
        info(`  Total saved: ${formatBytes(totalSaved)}`);
      }

      if (failures > 0) {
        process.exit(1);
      }
    });
}

// -- Helpers ------------------------------------------------------------------

/**
 * Decide whether an item can be skipped because we've already produced this
 * exact output. Skip only when not forced, a prior non-failed run exists, the
 * requested options are byte-for-byte the same as last time (so a changed
 * --to/--quality/--target-size always re-runs), AND one of the two write paths
 * proves nothing would change:
 *
 *   - Replace-in-place (recorded resultWpId === null): after a successful
 *     in-place write the live file IS the previous run's result, so the current
 *     download hash equals the prior RESULT hash. (Comparing against sourceHash
 *     here never matched, so every re-run used to re-compress from scratch —
 *     localpress#97.)
 *
 *   - Upload-as-new fallback (recorded resultWpId !== null, e.g. REST-only sites
 *     with no replace-in-place capability): the source attachment is never
 *     touched, so its live hash still equals the prior run's SOURCE hash.
 *     Without this branch every re-run re-optimized and uploaded yet another
 *     duplicate attachment. Skip when the source bytes are unchanged.
 *
 * Any row with `revertedAt` set (i.e. an `undo` has been applied) is treated as
 * non-skippable, regardless of write path. This is the entire point of the
 * `reverted_at` column (db.ts:173-174): the row stays in history for auditing but
 * must not block the attachment from being re-optimized. Without this guard, the
 * upload-as-new path would skip forever after undo because the source bytes are
 * never touched and its hash still matches the recorded `sourceHash`. The
 * replace-in-place path happened to escape by accident (hash reverts after undo),
 * but making the check explicit here ensures correct behaviour for both paths.
 * See OSS-919 / localpress#199.
 */
export function shouldSkipOptimize(
  lastProcessing: ProcessingHistoryRecord | null,
  currentSourceHash: string,
  perItemOpts: OptimizeOptions,
  force: boolean,
): boolean {
  if (force) return false;
  if (!lastProcessing || lastProcessing.status === 'failure') return false;
  // An undone (reverted) run must become eligible again — that is the whole
  // point of the reverted_at column (db.ts). Without this, a REST-only
  // upload-as-new run whose source was never touched would keep matching
  // sourceHash and skip forever after undo. See OSS-919 / localpress#199.
  if (lastProcessing.revertedAt !== null) return false;
  if (lastProcessing.paramsJson !== JSON.stringify(perItemOpts)) return false;

  if (lastProcessing.resultWpId === null) {
    // Replace-in-place (or a size-based "skipped" record where resultHash ===
    // sourceHash): the live file equals the recorded result.
    return lastProcessing.resultHash === currentSourceHash;
  }

  // Upload-as-new fallback: the untouched source still equals the recorded
  // source hash, so re-running would just duplicate the same new attachment.
  return lastProcessing.sourceHash === currentSourceHash;
}

function recordSuccess(
  db: SiteDb,
  siteName: string,
  item: MediaItem,
  sourceHash: string,
  resultHash: string,
  resultMimeType: string,
  opts: OptimizeOptions,
  durationMs: number,
  sizes: {
    bytesBefore: number;
    bytesAfter: number;
    resultWpId: number | null;
    width?: number | null;
    height?: number | null;
  },
  status: 'success' | 'skipped' = 'success',
): void {
  // `resultWpId === null` means the original attachment was replaced in
  // place, so the live file now IS the processed result — the attachments
  // table (which `verify` compares against) must reflect that, not the
  // pre-processing bytes. When a new attachment was uploaded instead, the
  // original item.id was never touched, so its record stays as-is.
  const wasReplacedInPlace = sizes.resultWpId === null;
  db.upsertAttachment({
    siteName,
    wpId: item.id,
    sourceUrl: item.url,
    sourceHash: wasReplacedInPlace ? resultHash : sourceHash,
    sizeBytes: wasReplacedInPlace ? sizes.bytesAfter : sizes.bytesBefore,
    width: wasReplacedInPlace ? (sizes.width ?? item.width ?? null) : (item.width ?? null),
    height: wasReplacedInPlace ? (sizes.height ?? item.height ?? null) : (item.height ?? null),
    mimeType: wasReplacedInPlace ? resultMimeType : item.mimeType,
    lastSeenAt: Date.now(),
  });
  db.recordProcessing({
    siteName,
    wpId: item.id,
    operation: 'optimize',
    paramsJson: JSON.stringify(opts),
    sourceHash,
    resultHash,
    bytesBefore: sizes.bytesBefore,
    bytesAfter: sizes.bytesAfter,
    resultWpId: sizes.resultWpId,
    ranAt: Date.now(),
    durationMs,
    status,
    errorMessage: null,
  });
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Parse a human-readable size string (e.g. "100kb", "1.5mb", "500b") into bytes.
 * Throws if the value is not recognised — Commander will surface the error.
 */
function parseTargetSize(value: string): number {
  const match = value.trim().match(/^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/i);
  if (!match) {
    throw new Error(
      `Invalid --target-size "${value}". Use a number with optional unit, e.g. 100kb, 1.5mb, 500b.`,
    );
  }
  const num = Number.parseFloat(match[1]);
  const unit = (match[2] ?? 'b').toLowerCase();
  switch (unit) {
    case 'kb':
      return Math.round(num * 1024);
    case 'mb':
      return Math.round(num * 1024 * 1024);
    case 'gb':
      return Math.round(num * 1024 * 1024 * 1024);
    default:
      return Math.round(num);
  }
}
