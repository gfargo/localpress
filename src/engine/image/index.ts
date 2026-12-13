/**
 * Public entry for the standalone image engine, published to npm as
 * `@gfargo/localpress-engine` (see packages/engine/).
 *
 * Everything reachable from this file must stay free of CLI, site-config,
 * logging, MCP and ONNX code: `test/unit/engine-entry.test.ts` walks the
 * import graph and fails if anything outside src/engine/image sneaks in.
 */

export {
  AnimatedImageError,
  UnsupportedFormatError,
  mimeToFormat,
  optimizeImage,
} from './optimize.ts';
export {
  LOCAL_MANIFEST_FILENAME,
  LocalBatchUsageError,
  localOutputRelativePath,
  optimizeLocalFiles,
} from './local-batch.ts';
export type {
  LocalBatchOptions,
  LocalBatchReport,
  LocalBatchTotals,
  LocalFileResult,
  LocalSkipReason,
} from './local-batch.ts';
export { SharpNotInstalledError, isSharpAvailable, loadSharp } from './sharp-loader.ts';
export { formatToMime, mimeToExtension } from './mime.ts';
export type {
  CompressionMode,
  ImageFormat,
  ImageInfo,
  OptimizeOptions,
  OptimizeResult,
} from './types.ts';
