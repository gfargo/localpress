# @gfargo/localpress-engine

The image engine from [localpress](https://github.com/gfargo/localpress), as a plain Node library. Bytes go in, optimized bytes and before/after stats come out. It has no WordPress, CLI, config or network code.

It's the same code the `localpress optimize`/`convert`/`resize` commands run. With the same sharp version and the same options, it produces the same bytes, with the default sharp encoder and with the optional jSquash encoder.

## Install

```bash
npm install @gfargo/localpress-engine sharp
```

- Node 22 or newer, ESM only.
- `sharp` (>= 0.33) is a peer dependency. Install it yourself, or reuse the copy your build already has.
- The optional jSquash WASM encoders (`encoder: 'jsquash'`) need the matching `@jsquash/*` packages (`@jsquash/webp`, `@jsquash/jpeg`, `@jsquash/avif`, `@jsquash/png`, `@jsquash/oxipng`). They are optional peers, loaded only when you ask for that encoder.

## Use

```js
import { readFile, writeFile } from 'node:fs/promises';
import { optimizeImage, AnimatedImageError, UnsupportedFormatError } from '@gfargo/localpress-engine';

const input = await readFile('screenshot.png');
const { bytes, before, after } = await optimizeImage(input, 'image/png', { toFormat: 'webp', quality: 85 });
await writeFile('screenshot.webp', bytes);
console.log(`${before.sizeBytes} → ${after.sizeBytes} bytes`);
```

### Options (`OptimizeOptions`)

| Option | Default | Notes |
| --- | --- | --- |
| `toFormat` | source format | `'jpeg' \| 'png' \| 'webp' \| 'avif' \| 'gif'` |
| `quality` | 80 (AVIF 65) | 0–100, codec-specific |
| `mode` | lossless for PNG, else lossy | `'lossy' \| 'lossless'` |
| `maxWidth` / `maxHeight` | none | fit inside, never enlarges |
| `stripMetadata` | `true` | EXIF orientation is always applied first |
| `targetSizeBytes` | none | binary-searches quality (jpeg/webp/avif) |
| `encoder` | `'sharp'` | `'jsquash'` uses the WASM codecs |

### Errors to handle

- `AnimatedImageError`: the source is animated and the target can't hold animation (e.g. GIF → JPEG). Animated GIF → WebP stays animated.
- `UnsupportedFormatError`: the target isn't something the engine can encode (e.g. SVG). Skip the file.
- `SharpNotInstalledError`: sharp couldn't be loaded. The engine never prompts or installs anything.

### A whole folder: `optimizeLocalFiles`

The same batch runner behind `localpress optimize --input … --out …`: it walks files and folders, mirrors them under `out` (`2024/05/shot.png` → `out/2024/05/shot.png.webp`), skips outputs that are newer than their input and were made with the same options, and reports skips instead of throwing.

```js
import { optimizeLocalFiles } from '@gfargo/localpress-engine';

const report = await optimizeLocalFiles({
  inputs: ['public/media/uploads'],
  out: '.webp-cache',
  optimize: { toFormat: 'webp', quality: 85 },
  concurrency: 4,
});
console.log(report.totals); // { files, written, skipped, failed, planned, ignored, bytesBefore, bytesAfter, savedBytes }
for (const r of report.results) {
  // r.status: 'written' | 'skipped' | 'failed' | 'planned' (dryRun)
  // r.skipReason: 'up-to-date' | 'animated' | 'unsupported-format' | 'larger-than-input' | 'ffmpeg-unavailable'
}
```

Other options: `force` (redo up-to-date files), `dryRun` (plan without encoding or writing), `onResult` (called per file, for progress), `gifToVideo` (below). A `larger-than-input` result writes nothing: serve the original. `out/.localpress-optimize.json` records the options each output was made with. Only bad arguments throw (`LocalBatchUsageError`: missing input, or `out` equal to an input folder).

### Animated GIFs → video (`gifToVideo`)

Animated GIFs can become a muted, looping video instead of animated WebP, usually around half the size of the WebP. Stills, including single-frame GIFs, still follow `optimize`.

```js
import { isFfmpegAvailable, optimizeLocalFiles } from '@gfargo/localpress-engine';

const report = await optimizeLocalFiles({
  inputs: ['public/media/uploads'],
  out: '.webp-cache',
  optimize: { toFormat: 'webp', quality: 85 },
  // Only when ffmpeg is there; otherwise animated GIFs keep going to animated WebP.
  gifToVideo: (await isFfmpegAvailable()) ? { format: 'mp4' } : undefined,
});
for (const r of report.results) {
  if (r.status === 'written' && r.video) {
    // r.output        → …/blog/loop.gif.mp4
    // r.video         → { format: 'mp4', mimeType: 'video/mp4', codec: 'h264',
    //                     width, height, sourceWidth, sourceHeight,
    //                     poster: '…/blog/loop.gif.poster.webp', posterBytes }
  }
}
```

- **Needs the `ffmpeg` binary**, with libx264 for MP4 or libvpx-vp9 for WebM. It's spawned, not bundled: `gifToVideo.ffmpegPath`, then the `LOCALPRESS_FFMPEG` env var, then `ffmpeg` on `PATH`. Install it with `brew install ffmpeg` or `apt-get install ffmpeg`. Without it, each animated GIF is skipped with `skipReason: 'ffmpeg-unavailable'` (nothing throws, and other files still convert). `isFfmpegAvailable(format?)` checks ahead of time.
- **Options:** `format` (`'mp4'`, the default: H.264, `yuv420p`, `+faststart`, plays everywhere; or `'webm'`: VP9), `crf` (default 23 for MP4, 31 for WebM; lower is better and larger), `background` (default `'#ffffff'`: transparency is flattened onto it), `poster` (default `true`), `ffmpegPath`. `optimize.maxWidth`/`maxHeight` scale the video; `optimize.quality` sets the poster's WebP quality.
- **Output:** `loop.gif` → `loop.gif.mp4` (or `.webm`) and `loop.gif.poster.webp` (the first frame, same size as the video). Width and height are always even (an odd edge is padded with `background`), since H.264 in `yuv420p` requires it. Frame timing follows the GIF's own delays; there's no audio track.
- **Same bookkeeping as images:** up-to-date videos are skipped and still report `video` (from the manifest). A video that isn't smaller than the GIF is `larger-than-input`: nothing is written, and a stale video and poster are deleted. Switching `gifToVideo` on or off removes the other mode's output for that GIF (`loop.gif.webp` vs `loop.gif.mp4`), so a consumer that checks which sibling exists never finds a stale one.
- `convertGifToVideo(path, options)` converts one GIF and returns `{ bytes, posterPng, width, height, mimeType, … }` without writing anything. `readGifInfo(bytes)` reads a GIF's size and whether it's animated, without decoding it. `convertGifToVideo` and `probeFfmpeg` throw `FfmpegUnavailableError` (with `reason: 'not-found' | 'missing-encoder'`) when ffmpeg can't do the job.

A page plays it with `<video autoplay muted loop playsinline width="…" height="…" poster="…"><source src="…" type="video/mp4"></video>`. Under WCAG 2.2.2, motion that lasts more than 5 seconds needs a way to pause it.

Also exported: `mimeToFormat`, `mimeToExtension`, `formatToMime`, `loadSharp`, `isSharpAvailable`, `probeFfmpeg`, `videoDimensions`, `DEFAULT_VIDEO_CRF`, and the `ImageFormat`, `ImageInfo`, `OptimizeOptions`, `OptimizeResult`, `CompressionMode`, `VideoFormat`, `LocalGifVideoOptions`, `LocalVideoInfo`, `GifToVideoOptions`, `GifToVideoResult`, `GifInfo` and `FfmpegInfo` types.

## License

MIT
