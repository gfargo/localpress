/**
 * jSquash WASM codec integration.
 *
 * Provides an alternative encoding path using the Squoosh-derived WASM codecs.
 * The main advantage over sharp's built-in encoders:
 *   - OxiPNG for significantly better lossless PNG compression
 *   - MozJPEG with full parameter control
 *   - Consistent cross-platform output (WASM, no native binaries)
 *
 * The jSquash codecs work with ImageData (raw RGBA pixel buffers), so we
 * use sharp for decoding/transforms and jSquash for the final encoding step.
 *
 * All codecs are lazy-loaded so they don't affect CLI boot time.
 */

import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { simd, threads } from 'wasm-feature-detect';
import type { ImageFormat } from './types.ts';

const require = createRequire(import.meta.url);

/**
 * Read a `.wasm` file's bytes off disk. jSquash's emscripten codecs are built
 * for `-sENVIRONMENT=web,worker`; their only non-throwing load path is
 * `WebAssembly.instantiateStreaming`, which Bun doesn't implement. Feeding
 * `wasmBinary` directly via `init()` bypasses that path entirely — emscripten
 * only reaches for streaming fetch when `wasmBinary` is unset.
 */
async function loadWasmBinary(specifier: string): Promise<ArrayBuffer> {
  const buf = await readFile(require.resolve(specifier));
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

let jpegReady: Promise<void> | undefined;
async function ensureJpeg(): Promise<void> {
  if (!jpegReady) {
    jpegReady = (async () => {
      const [{ init }, wasmBinary] = await Promise.all([
        import('@jsquash/jpeg/encode.js'),
        loadWasmBinary('@jsquash/jpeg/codec/enc/mozjpeg_enc.wasm'),
      ]);
      await init({ wasmBinary });
    })();
  }
  await jpegReady;
}

/**
 * Which @jsquash/webp encoder build to run.
 *
 * JavaScriptCore (Bun) on x64 runs the SIMD build to wrong bytes that even
 * vary from call to call: for the same pixels at q=85, Bun x64 wrote 145,356,
 * 146,350 and 145,534 bytes in three calls, while its scalar build — and both
 * builds under V8/Node, on x64 and arm64 — wrote the same 140,930 bytes every
 * time. So under Bun on x64 the scalar build is used even though `simd()`
 * says SIMD is supported. Exported for tests.
 */
export function selectWebpBuild(env: {
  simdSupported: boolean;
  isBun: boolean;
  arch: string;
}): 'simd' | 'scalar' {
  if (!env.simdSupported) return 'scalar';
  if (env.isBun && env.arch === 'x64') return 'scalar';
  return 'simd';
}

interface WebpEmscriptenModule {
  encode(
    data: Uint8ClampedArray,
    width: number,
    height: number,
    options: Record<string, number>,
  ): Uint8Array | null;
}

/**
 * Set when the scalar build is forced against `simd()`. `@jsquash/webp`'s own
 * `init()` picks its JS glue with the same `simd()` check, so it can't be told
 * to use the scalar build; load the scalar glue + wasm directly instead and
 * call the codec through this module.
 */
let webpScalarModule: WebpEmscriptenModule | undefined;
let webpReady: Promise<void> | undefined;
async function ensureWebp(): Promise<void> {
  if (!webpReady) {
    webpReady = (async () => {
      const simdSupported = await simd();
      const build = selectWebpBuild({
        simdSupported,
        isBun: typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined',
        arch: process.arch,
      });

      if (build === 'scalar' && simdSupported) {
        const [{ default: factory }, { initEmscriptenModule }, wasmBinary] = await Promise.all([
          import('@jsquash/webp/codec/enc/webp_enc.js'),
          import('@jsquash/webp/utils.js'),
          loadWasmBinary('@jsquash/webp/codec/enc/webp_enc.wasm'),
        ]);
        webpScalarModule = (await initEmscriptenModule(factory, undefined, {
          wasmBinary,
        })) as unknown as WebpEmscriptenModule;
        return;
      }

      const { init } = await import('@jsquash/webp/encode.js');
      const wasmBinary = await loadWasmBinary(
        build === 'simd'
          ? '@jsquash/webp/codec/enc/webp_enc_simd.wasm'
          : '@jsquash/webp/codec/enc/webp_enc.wasm',
      );
      await init({ wasmBinary });
    })();
  }
  await webpReady;
}

let avifReady: Promise<void> | undefined;
async function ensureAvif(): Promise<void> {
  if (!avifReady) {
    avifReady = (async () => {
      // Mirrors @jsquash/avif/encode.js's own selection logic so the WASM
      // bytes we preload match the variant its glue expects to import.
      const isRunningInNode =
        typeof process !== 'undefined' && !!process.release && process.release.name === 'node';
      const isRunningInCloudflareWorker =
        (globalThis as { caches?: { default?: unknown } }).caches?.default !== undefined;
      const useMultiThread = !isRunningInNode && !isRunningInCloudflareWorker && (await threads());

      const [{ init }, wasmBinary] = await Promise.all([
        import('@jsquash/avif/encode.js'),
        loadWasmBinary(
          useMultiThread
            ? '@jsquash/avif/codec/enc/avif_enc_mt.wasm'
            : '@jsquash/avif/codec/enc/avif_enc.wasm',
        ),
      ]);
      await init({ wasmBinary });
    })();
  }
  await avifReady;
}

/**
 * Encode raw pixel data using a jSquash WASM codec.
 */
export async function jsquashEncode(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  format: ImageFormat,
  quality: number,
): Promise<{ bytes: Buffer; codec: string }> {
  // Construct an ImageData-like object for jSquash.
  const imageData = {
    data: pixels,
    width,
    height,
    colorSpace: 'srgb' as const,
  };

  switch (format) {
    case 'jpeg': {
      await ensureJpeg();
      const jpegMod = await import('@jsquash/jpeg');
      const result = (await jpegMod.encode(imageData, { quality })) as ArrayBuffer;
      return { bytes: Buffer.from(result), codec: 'jsquash/mozjpeg' };
    }

    case 'png': {
      const pngMod = await import('@jsquash/png');
      const pngBuffer = (await pngMod.encode(imageData)) as ArrayBuffer;

      try {
        const oxipngMod = await import('@jsquash/oxipng');
        const optimized = (await oxipngMod.optimise(pngBuffer, { level: 3 })) as ArrayBuffer;
        return { bytes: Buffer.from(optimized), codec: 'jsquash/oxipng' };
      } catch {
        // OxiPNG failed; return the basic PNG.
        return { bytes: Buffer.from(pngBuffer), codec: 'jsquash/png' };
      }
    }

    case 'webp': {
      await ensureWebp();
      if (webpScalarModule) {
        // Same call @jsquash/webp's encode() makes, on the scalar module.
        const { defaultOptions } = await import('@jsquash/webp/meta.js');
        const result = webpScalarModule.encode(pixels, width, height, {
          ...defaultOptions,
          quality,
        });
        if (!result) throw new Error('jsquash/webp: encoding error');
        return {
          bytes: Buffer.from(result.buffer, result.byteOffset, result.byteLength),
          codec: 'jsquash/webp',
        };
      }
      const webpMod = await import('@jsquash/webp');
      const result = (await webpMod.encode(imageData, { quality })) as ArrayBuffer;
      return { bytes: Buffer.from(result), codec: 'jsquash/webp' };
    }

    case 'avif': {
      await ensureAvif();
      const avifMod = await import('@jsquash/avif');
      const result = (await avifMod.encode(imageData, {
        quality,
        speed: 6,
      })) as ArrayBuffer;
      return { bytes: Buffer.from(result), codec: 'jsquash/avif' };
    }

    default:
      throw new Error(
        `jSquash encoder does not support format '${format}'. Supported: jpeg, png, webp, avif. Use --encoder sharp for other formats.`,
      );
  }
}

/**
 * Check if a format is supported by the jSquash encoder.
 */
export function isJsquashSupported(format: ImageFormat): boolean {
  return ['jpeg', 'png', 'webp', 'avif'].includes(format);
}

export interface EncoderPreflightResult {
  ok: boolean;
  formats: Array<{ format: ImageFormat; ok: boolean; codec?: string; error?: string }>;
  firstError?: { format: ImageFormat; error: string };
}

/** A tiny 2x2 opaque RGBA buffer — just enough to exercise a codec's load/encode path. */
const PREFLIGHT_PIXELS = new Uint8ClampedArray([
  255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255,
]);

/**
 * Per-format ceiling for the pre-flight encode.
 *
 * A 2x2 encode is instant when the codec is healthy, so this only ever fires
 * when a WASM codec wedges. That is not hypothetical: under Bun some jSquash
 * builds can hang on init and never settle their promise. Because a pending
 * WASM job holds no libuv handle, the event loop drains and the process exits
 * 0 with no output at all — the caller never learns anything went wrong.
 * Bounding each probe converts that silent hang into an ordinary
 * "codec unavailable" result the caller can report.
 */
const PREFLIGHT_TIMEOUT_MS = 10_000;

/**
 * Attempt a tiny real encode for each requested format to confirm the jSquash
 * WASM codec actually loads and produces output. This is a one-time check
 * meant to run before a bulk `optimize --encoder jsquash` run touches
 * anything — a codec that fails to load today throws per-item, mid-run.
 *
 * A codec that neither resolves nor rejects within `PREFLIGHT_TIMEOUT_MS` is
 * reported as unavailable rather than allowed to stall the whole command.
 */
export async function preflightJsquashEncoder(
  formats: ImageFormat[],
  timeoutMs: number = PREFLIGHT_TIMEOUT_MS,
): Promise<EncoderPreflightResult> {
  const results: EncoderPreflightResult['formats'] = [];
  let firstError: EncoderPreflightResult['firstError'];

  for (const format of formats) {
    if (!isJsquashSupported(format)) continue;
    try {
      const { codec } = await withTimeout(
        jsquashEncode(PREFLIGHT_PIXELS, 2, 2, format, 75),
        timeoutMs,
        `jSquash ${format} codec did not respond within ${timeoutMs}ms (likely a wedged WASM build)`,
      );
      results.push({ format, ok: true, codec });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      results.push({ format, ok: false, error: message });
      if (!firstError) firstError = { format, error: message };
    }
  }

  return {
    ok: results.every((r) => r.ok),
    formats: results,
    firstError,
  };
}

/**
 * Reject with `message` if `promise` has not settled within `timeoutMs`.
 *
 * The timer is deliberately NOT `unref`'d. A wedged WASM job holds no libuv
 * handle, so without a referenced timer keeping the loop alive the process
 * would simply drain and exit 0 before the timeout could fire — reproducing
 * the silent-exit bug this guard exists to prevent. The timer is always
 * cleared in `finally`, so a healthy probe never delays exit.
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timeoutHandle);
  }
}
